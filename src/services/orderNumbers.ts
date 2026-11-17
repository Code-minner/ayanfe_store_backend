import { prisma } from "../db.js";
import { nextInvoiceNumber } from "./documents.js";

async function invoiceExists(code: string) {
  const hit = await prisma.order.findFirst({
    where: { invoiceNumber: code },
    select: { id: true },
  });
  return Boolean(hit);
}

async function listInvoiceNumbers() {
  const rows = await prisma.order.findMany({
    where: { invoiceNumber: { not: null } },
    select: { invoiceNumber: true },
  });
  return rows
    .map((row) => row.invoiceNumber)
    .filter((value): value is string => Boolean(value));
}

/** Allocate the next customer-facing order number (0001, 0002, 0003, ...). */
export async function allocateInvoiceNumber() {
  return nextInvoiceNumber(invoiceExists, listInvoiceNumbers);
}
