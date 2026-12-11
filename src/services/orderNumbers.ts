import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import {
  formatOrderNumber,
  ORDER_NUMBER_START,
  parseProgressiveOrderNumber,
} from "./documents.js";

const INVOICE_COUNTER = "invoice";

async function invoiceExists(code: string) {
  const hit = await prisma.order.findFirst({
    where: { invoiceNumber: code },
    select: { id: true },
  });
  return Boolean(hit);
}

async function highestInvoiceNumber() {
  const rows = await prisma.order.findMany({
    where: { invoiceNumber: { not: null } },
    select: { invoiceNumber: true },
  });
  let max = ORDER_NUMBER_START - 1;
  for (const row of rows) {
    const n = parseProgressiveOrderNumber(row.invoiceNumber);
    if (n !== null && n > max) max = n;
  }
  return max;
}

/** First use: start the counter from the highest number already on an order. */
async function ensureInvoiceCounter() {
  const existing = await prisma.counter.findUnique({ where: { key: INVOICE_COUNTER } });
  if (existing) return;
  try {
    await prisma.counter.create({
      data: { key: INVOICE_COUNTER, value: await highestInvoiceNumber() },
    });
  } catch (err) {
    // Another request created it first.
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) {
      throw err;
    }
  }
}

/**
 * Allocate the next customer-facing order number (0001, 0002, 0003, ...).
 * The counter increment is a single atomic UPDATE, so concurrent orders
 * always get different numbers.
 */
export async function allocateInvoiceNumber() {
  await ensureInvoiceCounter();
  for (let attempt = 0; attempt < 20; attempt++) {
    const { value } = await prisma.counter.update({
      where: { key: INVOICE_COUNTER },
      data: { value: { increment: 1 } },
    });
    const candidate = formatOrderNumber(value);
    if (!(await invoiceExists(candidate))) return candidate;
  }
  throw new Error("Could not allocate a free invoice number");
}
