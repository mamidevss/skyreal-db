import { SkyrealDB } from "skyreal-db";

const db = new SkyrealDB({ path: process.argv[2] });
await db.connect();
await db.transaction(async tx => {
  await tx.collection("accounts").create({ _id: "first", amount: 7 });
  await tx.collection("transfers").create({ _id: "second", amount: 7 });
});
process.send("committed");
await new Promise(() => { setInterval(() => {}, 1000); });
