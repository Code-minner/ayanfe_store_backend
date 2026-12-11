import { prisma } from "./db.js";
import { getStockIssues } from "./services/inventory.js";

async function main() {
  try {
    const n = await prisma.stockHold.count();
    console.log("StockHold count:", n);
  } catch (e) {
    console.error("StockHold query failed:", e);
  }

  try {
    const product = await prisma.product.findFirst({
      where: { active: true, stock: { gt: 0 } },
      select: { id: true, name: true, image: true, price: true, stock: true },
    });
    if (!product) {
      console.log("No product to test");
      return;
    }
    const issues = await getStockIssues([
      {
        productId: product.id,
        name: product.name,
        quantity: 1,
        price: product.price,
      },
    ]);
    console.log("getStockIssues ok:", issues);
  } catch (e) {
    console.error("getStockIssues failed:", e);
  } finally {
    await prisma.$disconnect();
  }
}

void main();
