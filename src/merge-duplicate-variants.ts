/**
 * One-time DB cleanup: merges duplicate size/option variant rows on all
 * existing products into one row per size with per-color stock combined,
 * and recalculates product.stock, product.price, and product.colors.
 *
 * Usage:
 *   npx tsx src/merge-duplicate-variants.ts --dry-run
 *   npx tsx src/merge-duplicate-variants.ts
 */
import { Prisma } from "./generated/prisma/client.js";
import { prisma } from "./db.js";

type ColorEntry = { color: string; stock: number };

type MergedVariant = {
  id: string;
  label: string;
  price: number;
  stock: number;
  maxPerOrder?: number;
  colors?: ColorEntry[];
};

function parseColorEntries(raw: unknown): ColorEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: ColorEntry[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === "string") {
      const color = entry.trim();
      if (!color) continue;
      const key = color.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ color, stock: 0 });
    } else if (entry && typeof entry === "object") {
      const color = String((entry as { color?: unknown }).color ?? "").trim();
      if (!color) continue;
      const key = color.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const stock = Math.max(
        0,
        Math.floor(Number((entry as { stock?: unknown }).stock) || 0)
      );
      out.push({ color, stock });
    }
  }
  return out;
}

function mergeProductVariants(raw: unknown): {
  merged: MergedVariant[];
  hadDuplicates: boolean;
  beforeCount: number;
} {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { merged: [], hadDuplicates: false, beforeCount: 0 };
  }

  const map = new Map<
    string,
    {
      id: string;
      label: string;
      price: number;
      stock: number;
      maxPerOrder?: number;
      colors: ColorEntry[];
    }
  >();

  let validCount = 0;

  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const label = String(obj.label ?? "").trim();
    if (!label) continue;
    validCount += 1;

    const id =
      String(obj.id ?? "").trim() || label.toLowerCase().replace(/\s+/g, "-");
    const price = Math.max(0, Number(obj.price) || 0);
    const maxRaw = Number(obj.maxPerOrder);
    const maxPerOrder =
      Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : undefined;
    const colors = parseColorEntries(obj.colors);
    const stockFromColors = colors.reduce((sum, c) => sum + c.stock, 0);
    const stock =
      colors.length > 0
        ? stockFromColors
        : Math.max(0, Math.floor(Number(obj.stock) || 0));

    const key = label.toLowerCase();
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        id,
        label,
        price,
        stock,
        maxPerOrder,
        colors,
      });
    } else {
      for (const c of colors) {
        const hit = existing.colors.find(
          (x) => x.color.toLowerCase() === c.color.toLowerCase()
        );
        if (hit) hit.stock += c.stock;
        else existing.colors.push({ ...c });
      }
      if (maxPerOrder && maxPerOrder > 0) {
        existing.maxPerOrder = Math.max(existing.maxPerOrder ?? 0, maxPerOrder);
      }
      existing.price = Math.min(existing.price, price);
      existing.stock =
        existing.colors.length > 0
          ? existing.colors.reduce((sum, c) => sum + c.stock, 0)
          : existing.stock + stock;
    }
  }

  const merged: MergedVariant[] = [...map.values()].map((entry) => ({
    id: entry.id,
    label: entry.label,
    price: entry.price,
    stock: entry.stock,
    ...(entry.maxPerOrder && entry.maxPerOrder > 0
      ? { maxPerOrder: entry.maxPerOrder }
      : {}),
    ...(entry.colors.length ? { colors: entry.colors } : {}),
  }));

  return {
    merged,
    hadDuplicates: merged.length < validCount,
    beforeCount: validCount,
  };
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const products = await prisma.product.findMany({
    select: {
      id: true,
      slug: true,
      name: true,
      price: true,
      stock: true,
      colors: true,
      variants: true,
    },
  });

  let scanned = 0;
  let needsUpdate = 0;
  let updated = 0;

  for (const p of products) {
    scanned += 1;
    const { merged, hadDuplicates, beforeCount } = mergeProductVariants(p.variants);
    if (!hadDuplicates) continue;

    needsUpdate += 1;
    const nextPrice = merged.length
      ? Math.min(...merged.map((v) => v.price))
      : p.price;
    const nextStock = merged.reduce((sum, v) => sum + v.stock, 0);
    const nextColors = [
      ...new Set(
        merged.flatMap((v) =>
          Array.isArray(v.colors) ? v.colors.map((c) => c.color) : []
        )
      ),
    ];

    console.log(
      `${dryRun ? "[DRY RUN] " : ""}Merging "${p.name}" (${p.slug}): ${beforeCount} -> ${merged.length} size rows | stock ${p.stock} -> ${nextStock}`
    );

    if (!dryRun) {
      await prisma.product.update({
        where: { id: p.id },
        data: {
          variants: merged as Prisma.InputJsonValue,
          price: nextPrice,
          stock: nextStock,
          colors: nextColors.length ? nextColors : p.colors,
        },
      });
      updated += 1;
    }
  }

  console.log(
    JSON.stringify({ dryRun, scanned, needsUpdate, updated }, null, 2)
  );
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
