import { SkyrealDB } from "skyreal-db";

const db = new SkyrealDB({ path: "./data/queries" });
await db.connect();
try {
  const products = db.collection("products");
  await products.createIndex("category");
  await products.insertMany([{ category: "books", price: 14 }, { category: "books", price: 22 }, { category: "games", price: 50 }]);
  console.log(await products.find({ category: "books", price: { $gte: 10 } }).sort({ price: -1 }).limit(5));
  console.log(await products.paginate({}, { page: 1, pageSize: 2, select: { price: 1 } }));
  console.log(await products.aggregate([{ $group: { _id: "$category", total: { $sum: "$price" } } }]));
} finally {
  await db.disconnect();
}
