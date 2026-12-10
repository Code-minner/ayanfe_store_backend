import { prisma } from "../db.js";

export const HOLD_MINUTES = 5;

function norm(s?: string | null) {
  return (s || "").trim().toLowerCase();
}

export function holdBucketKey(opts: {
  productId: string;
  variantId?: string | null;
  size?: string | null;
  color?: string | null;
}) {
  return [
    opts.productId,
    norm(opts.variantId),
    norm(opts.size),
    norm(opts.color),
  ].join("::");
}

export async function purgeExpiredHolds() {
  await prisma.stockHold.deleteMany({
    where: { expiresAt: { lte: new Date() } },
  });
}

/** Active held qty for a stock bucket, optionally excluding one checkout session. */
export async function heldQuantity(opts: {
  productId: string;
  variantId?: string | null;
  size?: string | null;
  color?: string | null;
  exceptSessionId?: string | null;
}) {
  await purgeExpiredHolds();
  const rows = await prisma.stockHold.findMany({
    where: {
      productId: opts.productId,
      expiresAt: { gt: new Date() },
      ...(opts.exceptSessionId
        ? { sessionId: { not: opts.exceptSessionId } }
        : {}),
    },
    select: {
      variantId: true,
      size: true,
      color: true,
      quantity: true,
    },
  });

  const wantVariant = norm(opts.variantId);
  const wantSize = norm(opts.size);
  const wantColor = norm(opts.color);

  return rows.reduce((sum, row) => {
    const rowVariant = norm(row.variantId);
    const rowSize = norm(row.size);
    const rowColor = norm(row.color);

    if (wantSize && rowSize && wantSize !== rowSize) return sum;
    if (wantColor && rowColor && wantColor !== rowColor) return sum;
    if (wantVariant && rowVariant && wantVariant !== rowVariant) {
      if (!(wantSize && rowSize && wantSize === rowSize)) return sum;
    }
    if (!wantSize && !wantVariant && !wantColor) {
      return sum + row.quantity;
    }
    return sum + row.quantity;
  }, 0);
}

/** Per-bucket holds for one product (variant/size/color). */
export async function heldBucketsForProduct(productId: string) {
  const all = await heldBucketsForProducts([productId]);
  return all.get(productId) ?? new Map<string, number>();
}

/** Batch hold buckets keyed by productId. */
export async function heldBucketsForProducts(productIds: string[]) {
  await purgeExpiredHolds();
  const out = new Map<string, Map<string, number>>();
  if (!productIds.length) return out;
  const rows = await prisma.stockHold.findMany({
    where: {
      productId: { in: productIds },
      expiresAt: { gt: new Date() },
    },
    select: {
      productId: true,
      variantId: true,
      size: true,
      color: true,
      quantity: true,
    },
  });
  for (const row of rows) {
    let bucket = out.get(row.productId);
    if (!bucket) {
      bucket = new Map();
      out.set(row.productId, bucket);
    }
    const key = holdBucketKey({
      productId: row.productId,
      variantId: row.variantId,
      size: row.size,
      color: row.color,
    });
    bucket.set(key, (bucket.get(key) ?? 0) + row.quantity);
  }
  return out;
}

export async function releaseHolds(sessionId: string) {
  if (!sessionId.trim()) return;
  await prisma.stockHold.deleteMany({ where: { sessionId } });
}

export async function replaceCheckoutHolds(
  sessionId: string,
  items: {
    productId: string;
    variantId?: string;
    size?: string;
    color?: string;
    quantity: number;
  }[],
  holdMinutes = HOLD_MINUTES
) {
  const sid = sessionId.trim();
  const expiresAt = new Date(Date.now() + holdMinutes * 60 * 1000);
  await purgeExpiredHolds();
  await prisma.stockHold.deleteMany({ where: { sessionId: sid } });

  for (const line of items) {
    if (!line.productId || line.quantity <= 0) continue;
    await prisma.stockHold.create({
      data: {
        sessionId: sid,
        productId: line.productId,
        variantId: line.variantId || "",
        size: (line.size || "").trim(),
        color: (line.color || "").trim(),
        quantity: line.quantity,
        expiresAt,
      },
    });
  }

  return { expiresAt, holdMinutes };
}
