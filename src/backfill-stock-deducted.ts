import { prisma } from "./db.js";

/**
 * Marks orders whose stock was already reduced before the stockDeducted flag
 * existed: bank transfers (deducted at placement) and Paystack orders that
 * reached paid or later. Cancelled/failed orders stay unflagged so their old
 * stock is not suddenly restored. Safe to run more than once.
 */
async function main() {
  const marked = await prisma.order.updateMany({
    where: {
      stockDeducted: false,
      status: { notIn: ["cancelled", "failed"] },
      OR: [
        { paymentMethod: "bank_transfer" },
        { status: { in: ["paid", "processing", "shipped", "completed"] } },
      ],
    },
    data: { stockDeducted: true },
  });
  const settled = await prisma.order.updateMany({
    where: { stockDeducted: true, status: { in: ["cancelled", "failed"] } },
    data: { stockDeducted: false },
  });
  console.log(
    `Marked ${marked.count} orders as stockDeducted; cleared ${settled.count} cancelled/failed`
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
