import { prisma } from "./db.js";

async function main() {
  const cat = await prisma.category.upsert({
    where: { slug: "bags" },
    create: {
      slug: "bags",
      name: "Bags",
      description: "Handbags, tote bags, and everyday carry.",
      heroImage: "/assets/clothing.png",
      icon: "/assets/Featured5.png",
    },
    update: {
      name: "Bags",
      description: "Handbags, tote bags, and everyday carry.",
    },
  });
  console.log("Upserted category:", cat.slug, cat.name);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
