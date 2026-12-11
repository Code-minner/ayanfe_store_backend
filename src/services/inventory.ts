import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { AppError } from "../utils/AppError.js";
import { heldQuantity } from "./stockHolds.js";

export type StockCheckOptions = {
  /** Ignore this shopper's own checkout hold when checking availability. */
  exceptSessionId?: string | null;
};

export type OrderLineInput = {
  productId?: string;
  variantId?: string;
  /** Size/option label (fallback lookup if a variant was merged after being added to cart). */
  size?: string;
  /** Color choice. Stock and max limits apply per size+color when color stocks exist. */
  color?: string;
  name: string;
  quantity: number;
  price: number;
};

export type PackColorStock = {
  color: string;
  stock: number;
};

export type PackVariant = {
  id: string;
  label: string;
  price: number;
  stock: number;
  maxPerOrder?: number;
  colors?: PackColorStock[];
};

function parseColorEntries(raw: unknown): PackColorStock[] {
  if (!Array.isArray(raw)) return [];
  const out: PackColorStock[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string") {
      const color = item.trim();
      if (!color) continue;
      const key = color.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ color, stock: 0 });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const color = String((item as { color?: unknown }).color || "").trim();
    if (!color) continue;
    const key = color.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const stockRaw = (item as { stock?: unknown }).stock;
    out.push({
      color,
      stock: Math.max(0, Math.floor(typeof stockRaw === "number" ? stockRaw : 0)),
    });
  }
  return out;
}

export function parseVariants(raw: unknown): PackVariant[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (v): v is Record<string, unknown> =>
        Boolean(v) &&
        typeof v === "object" &&
        typeof (v as { id?: unknown }).id === "string" &&
        typeof (v as { label?: unknown }).label === "string" &&
        typeof (v as { price?: unknown }).price === "number" &&
        typeof (v as { stock?: unknown }).stock === "number"
    )
    .map((v) => {
      const maxRaw = v.maxPerOrder;
      const maxPerOrder =
        typeof maxRaw === "number" && Number.isFinite(maxRaw) && maxRaw > 0
          ? Math.floor(maxRaw)
          : undefined;
      const rawColors = v.colors;
      const hasStructuredColorStock =
        Array.isArray(rawColors) &&
        rawColors.some((c) => c && typeof c === "object" && "stock" in c);
      const colors = parseColorEntries(rawColors);
      const stockFromColors = colors.reduce((sum, c) => sum + c.stock, 0);
      const rawSizeStock = Math.max(0, Math.floor(v.stock as number));
      // Real per-color inventory only when at least one color has stock > 0.
      // Legacy rows often keep {color, stock:0} labels while size stock is still
      // on the pack. Treating those as color inventory made cart OK / checkout OOS.
      const usesColorInventory = hasStructuredColorStock && stockFromColors > 0;
      const stock = usesColorInventory ? stockFromColors : rawSizeStock;
      return {
        id: v.id as string,
        label: v.label as string,
        price: v.price as number,
        stock,
        ...(maxPerOrder ? { maxPerOrder } : {}),
        ...(usesColorInventory && colors.length ? { colors } : {}),
      };
    });
}

function normalizeColor(color?: string) {
  return (color || "").trim().toLowerCase();
}

function findColorStock(pack: PackVariant, color?: string): number | null {
  if (!pack.colors?.length) return null;
  const key = normalizeColor(color);
  if (!key) return 0;
  const hit = pack.colors.find((c) => normalizeColor(c.color) === key);
  // Unknown / renamed color: do not pretend stock is 0 (that blocked checkout).
  if (!hit) return null;
  return hit.stock;
}

/** One cart choice: product + option + color (e.g. size 42 green). */
function choiceKey(line: OrderLineInput) {
  return `${line.productId || "unknown"}::${line.variantId || "base"}::${normalizeColor(line.color)}`;
}

/**
 * Physical stock bucket.
 * With per-color stocks: product + option + color.
 * Legacy (no color stocks): product + option only.
 */
function stockKey(line: OrderLineInput, pack?: PackVariant | null) {
  if (pack?.colors?.length) {
    return `${line.productId || "unknown"}::${line.variantId || "base"}::${normalizeColor(line.color)}`;
  }
  return `${line.productId || "unknown"}::${line.variantId || "base"}`;
}

function aggregateBy(
  items: OrderLineInput[],
  keyFn: (line: OrderLineInput) => string
) {
  const map = new Map<string, OrderLineInput>();
  for (const item of items) {
    const key = keyFn(item);
    const prev = map.get(key);
    if (prev) {
      prev.quantity += item.quantity;
    } else {
      map.set(key, { ...item });
    }
  }
  return [...map.values()];
}

function findMatchingVariant(
  variants: PackVariant[],
  variantId?: string,
  size?: string
): PackVariant | undefined {
  if (variantId) {
    const byId = variants.find((v) => v.id === variantId);
    if (byId) return byId;
  }
  if (size?.trim()) {
    const key = size.trim().toLowerCase();
    return variants.find((v) => v.label.trim().toLowerCase() === key);
  }
  return undefined;
}

function toOrderLines(items: unknown): OrderLineInput[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((i): i is Record<string, unknown> => Boolean(i) && typeof i === "object")
    .map((i) => ({
      productId: typeof i.productId === "string" ? i.productId : undefined,
      variantId: typeof i.variantId === "string" ? i.variantId : undefined,
      size: typeof i.size === "string" ? i.size : undefined,
      color: typeof i.color === "string" ? i.color : undefined,
      name: typeof i.name === "string" ? i.name : "Item",
      quantity: typeof i.quantity === "number" ? i.quantity : 0,
      price: typeof i.price === "number" ? i.price : 0,
    }))
    .filter((i) => i.productId && i.quantity > 0);
}

export type StockIssue = {
  productId?: string;
  variantId?: string;
  size?: string;
  color?: string;
  name: string;
  message: string;
  available: number;
  requested: number;
};

async function freeStockForLine(
  line: OrderLineInput,
  physical: number,
  opts?: StockCheckOptions
) {
  const held = await heldQuantity({
    productId: line.productId!,
    variantId: line.variantId,
    size: line.size,
    color: line.color,
    exceptSessionId: opts?.exceptSessionId,
  });
  return Math.max(0, physical - held);
}

/**
 * Non-throwing stock check used by checkout validate + assertStockAvailable.
 * Subtracts other shoppers' active checkout holds from free stock.
 */
export async function getStockIssues(
  items: OrderLineInput[],
  opts?: StockCheckOptions
): Promise<StockIssue[]> {
  const choiceLines = aggregateBy(items, choiceKey);
  const issues: StockIssue[] = [];

  const missingId = choiceLines.find((l) => !l.productId);
  if (missingId) {
    issues.push({
      name: missingId.name,
      message: `Missing product id for "${missingId.name}". Please remove it from cart and add it again.`,
      available: 0,
      requested: missingId.quantity,
    });
    return issues;
  }

  const ids = [...new Set(choiceLines.map((l) => l.productId!))];
  const products = await prisma.product.findMany({
    where: { id: { in: ids }, active: true },
  });
  const byId = new Map(products.map((p) => [p.id, p]));

  for (const line of choiceLines) {
    const base = {
      productId: line.productId,
      variantId: line.variantId,
      size: line.size,
      color: line.color,
      name: line.name,
      requested: line.quantity,
    };
    const product = byId.get(line.productId!);
    if (!product) {
      issues.push({
        ...base,
        message: `"${line.name}" is no longer available.`,
        available: 0,
      });
      continue;
    }

    const variants = parseVariants(product.variants);
    if (line.variantId || (line.size && variants.length > 0)) {
      const pack = findMatchingVariant(variants, line.variantId, line.size);
      if (!pack) {
        issues.push({
          ...base,
          message: `That option for "${line.name}" is no longer available. Please choose another.`,
          available: 0,
        });
        continue;
      }
      if (pack.maxPerOrder && line.quantity > pack.maxPerOrder) {
        const colorBit = line.color ? ` / ${line.color}` : "";
        issues.push({
          ...base,
          message: `You can only buy ${pack.maxPerOrder} of "${product.name}" (${pack.label}${colorBit}) per order. Pick another size or color for the rest.`,
          available: pack.maxPerOrder,
        });
      }

      const colorStock = findColorStock(pack, line.color);
      if (pack.colors?.length) {
        if (!normalizeColor(line.color)) {
          issues.push({
            ...base,
            message: `"${product.name}" (${pack.label}) needs a color selected.`,
            available: 0,
          });
          continue;
        }
        if (colorStock === null) {
          issues.push({
            ...base,
            message: `The color "${line.color}" for "${product.name}" (${pack.label}) is no longer available. Please remove it from cart and choose another.`,
            available: 0,
          });
          continue;
        }
        const available = await freeStockForLine(line, colorStock, opts);
        if (line.quantity > available) {
          issues.push({
            ...base,
            message:
              available <= 0
                ? `"${product.name}" (${pack.label} / ${line.color}) is held by another customer right now. Try again in a few minutes or pick another option.`
                : `Only ${available} of "${product.name}" (${pack.label} / ${line.color}) left in stock. You asked for ${line.quantity}.`,
            available,
          });
        }
      } else {
        const available = await freeStockForLine(line, pack.stock, opts);
        if (line.quantity > available) {
          issues.push({
            ...base,
            message:
              available <= 0
                ? `"${product.name} (${pack.label})" is held by another customer right now. Try again in a few minutes or pick another option.`
                : `Only ${available} of "${product.name} (${pack.label})" left in stock. You asked for ${line.quantity}.`,
            available,
          });
        }
      }
    } else if (variants.length > 0) {
      issues.push({
        ...base,
        message: `"${product.name}" needs an option selected. Please choose one on the product page.`,
        available: 0,
      });
    } else {
      const available = await freeStockForLine(line, product.stock, opts);
      if (line.quantity > available) {
        issues.push({
          ...base,
          message:
            available <= 0
              ? `"${product.name}" is held by another customer right now. Try again in a few minutes.`
              : `Only ${available} of "${product.name}" left in stock. You asked for ${line.quantity}.`,
          available,
        });
      }
    }
  }

  return issues;
}

/**
 * Ensures every line has enough stock and respects per-choice maxPerOrder.
 */
export async function assertStockAvailable(
  items: OrderLineInput[],
  opts?: StockCheckOptions
) {
  const issues = await getStockIssues(items, opts);
  if (issues[0]) throw new AppError(400, issues[0].message);
}

/**
 * Reduces stock for an order exactly once. The stockDeducted flag is claimed
 * atomically, so concurrent verify/approve calls cannot double-deduct.
 */
export async function deductStockForOrderOnce(orderId: string) {
  const claimed = await prisma.order.updateMany({
    where: { id: orderId, stockDeducted: false },
    data: { stockDeducted: true },
  });
  if (claimed.count !== 1) return false;
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { items: true },
  });
  try {
    await adjustStockForItems(order?.items, -1);
  } catch (err) {
    await prisma.order.update({
      where: { id: orderId },
      data: { stockDeducted: false },
    });
    throw err;
  }
  return true;
}

/**
 * Puts stock back when a deducted order is cancelled or its payment rejected.
 * Clears stockDeducted, so marking the order paid again deducts again.
 */
export async function restoreStockForOrderOnce(orderId: string) {
  const claimed = await prisma.order.updateMany({
    where: { id: orderId, stockDeducted: true },
    data: { stockDeducted: false },
  });
  if (claimed.count !== 1) return false;
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { items: true },
  });
  try {
    await adjustStockForItems(order?.items, 1);
  } catch (err) {
    await prisma.order.update({
      where: { id: orderId },
      data: { stockDeducted: true },
    });
    throw err;
  }
  return true;
}

/**
 * Moves pack / color / base stock down (-1) or back up (+1) for order lines.
 * All lines commit together, so a failure never leaves stock half-adjusted.
 */
async function adjustStockForItems(items: unknown, direction: 1 | -1) {
  const orderLines = toOrderLines(items);
  if (!orderLines.length) return;
  const productIds = [...new Set(orderLines.map((l) => l.productId!))].sort();

  await prisma.$transaction(async (tx) => {
    // Lock rows in a fixed order so concurrent orders cannot overwrite each
    // other's stock or deadlock.
    for (const id of productIds) {
      await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${id} FOR UPDATE`;
    }
    for (const line of orderLines) {
      await adjustLine(tx, line, direction * line.quantity);
    }
  });
}

async function adjustLine(tx: Prisma.TransactionClient, line: OrderLineInput, delta: number) {
  const product = await tx.product.findUnique({ where: { id: line.productId! } });
  if (!product) return;
  const apply = (stock: number) => Math.max(0, stock + delta);

  const variants = parseVariants(product.variants);
  const matchedPack =
    variants.length > 0
      ? findMatchingVariant(variants, line.variantId, line.size)
      : undefined;
  if (matchedPack) {
    const nextVariants = variants.map((v) => {
      if (v.id !== matchedPack.id) return v;
      if (v.colors?.length) {
        const key = normalizeColor(line.color);
        const colors = v.colors.map((c) =>
          key && normalizeColor(c.color) === key ? { ...c, stock: apply(c.stock) } : c
        );
        const stock = colors.reduce((sum, c) => sum + c.stock, 0);
        return { ...v, colors, stock };
      }
      return { ...v, stock: apply(v.stock) };
    });
    const stockSum = nextVariants.reduce((sum, v) => sum + v.stock, 0);
    await tx.product.update({
      where: { id: product.id },
      data: {
        variants: nextVariants as Prisma.InputJsonValue,
        stock: stockSum,
      },
    });
  } else {
    await tx.product.update({
      where: { id: product.id },
      data: { stock: apply(product.stock) },
    });
  }
}
