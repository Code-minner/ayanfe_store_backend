import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { AppError } from "../utils/AppError.js";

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

/**
 * Ensures every line has enough stock and respects per-choice maxPerOrder.
 */
export async function assertStockAvailable(items: OrderLineInput[]) {
  const choiceLines = aggregateBy(items, choiceKey);

  const missingId = choiceLines.find((l) => !l.productId);
  if (missingId) {
    throw new AppError(
      400,
      `Missing product id for "${missingId.name}". Please remove it from cart and add it again.`
    );
  }

  const ids = [...new Set(choiceLines.map((l) => l.productId!))];
  const products = await prisma.product.findMany({
    where: { id: { in: ids }, active: true },
  });
  const byId = new Map(products.map((p) => [p.id, p]));

  for (const line of choiceLines) {
    const product = byId.get(line.productId!);
    if (!product) {
      throw new AppError(400, `"${line.name}" is no longer available.`);
    }

    const variants = parseVariants(product.variants);
    if (line.variantId || (line.size && variants.length > 0)) {
      const pack = findMatchingVariant(variants, line.variantId, line.size);
      if (!pack) {
        throw new AppError(
          400,
          `That option for "${line.name}" is no longer available. Please choose another.`
        );
      }
      if (pack.maxPerOrder && line.quantity > pack.maxPerOrder) {
        const colorBit = line.color ? ` / ${line.color}` : "";
        throw new AppError(
          400,
          `You can only buy ${pack.maxPerOrder} of "${product.name}" (${pack.label}${colorBit}) per order. Pick another size or color for the rest.`
        );
      }

      const colorStock = findColorStock(pack, line.color);
      if (pack.colors?.length) {
        if (!normalizeColor(line.color)) {
          throw new AppError(400, `"${product.name}" (${pack.label}) needs a color selected.`);
        }
        if (colorStock === null) {
          throw new AppError(
            400,
            `The color "${line.color}" for "${product.name}" (${pack.label}) is no longer available. Please remove it from cart and choose another.`
          );
        }
        if (line.quantity > colorStock) {
          throw new AppError(
            400,
            `Only ${colorStock} of "${product.name}" (${pack.label} / ${line.color}) left in stock. You asked for ${line.quantity}.`
          );
        }
      } else if (line.quantity > pack.stock) {
        throw new AppError(
          400,
          `Only ${pack.stock} of "${product.name} (${pack.label})" left in stock. You asked for ${line.quantity}.`
        );
      }
    } else if (variants.length > 0) {
      throw new AppError(
        400,
        `"${product.name}" needs an option selected. Please choose one on the product page.`
      );
    } else if (line.quantity > product.stock) {
      throw new AppError(
        400,
        `Only ${product.stock} of "${product.name}" left in stock. You asked for ${line.quantity}.`
      );
    }
  }
}

/** Decrements pack / color / base stock when an order is placed or paid. */
export async function decrementStockForPaidOrder(items: unknown) {
  const orderLines = toOrderLines(items);

  for (const line of orderLines) {
    const product = await prisma.product.findUnique({ where: { id: line.productId! } });
    if (!product) continue;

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
            key && normalizeColor(c.color) === key
              ? { ...c, stock: Math.max(0, c.stock - line.quantity) }
              : c
          );
          const stock = colors.reduce((sum, c) => sum + c.stock, 0);
          return { ...v, colors, stock };
        }
        return { ...v, stock: Math.max(0, v.stock - line.quantity) };
      });
      const stockSum = nextVariants.reduce((sum, v) => sum + v.stock, 0);
      await prisma.product.update({
        where: { id: product.id },
        data: {
          variants: nextVariants as Prisma.InputJsonValue,
          stock: stockSum,
        },
      });
    } else {
      await prisma.product.update({
        where: { id: product.id },
        data: { stock: Math.max(0, product.stock - line.quantity) },
      });
    }
  }
}
