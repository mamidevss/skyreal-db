import { SkyrealDB } from "skyreal-db";

const db = new SkyrealDB({ path: "./data/transactions" });
await db.connect();
try {
  const accounts = db.collection("accounts");
  const journal = db.collection("journal");
  const payer = await accounts.create({ balance: 100 });
  const payee = await accounts.create({ balance: 25 });
  const amount = 30;
  await db.transaction(async tx => {
    const accounts = tx.collection("accounts");
    const source = await accounts.findById(payer._id);
    if (source.balance < amount) throw new Error("Insufficient funds");
    await accounts.updateOne({ _id: payer._id }, { $inc: { balance: -amount } });
    await accounts.updateOne({ _id: payee._id }, { $inc: { balance: amount } });
    await tx.collection("journal").create({ payer: payer._id, payee: payee._id, amount });
  });
  console.log(await accounts.find({ _id: { $in: [payer._id, payee._id] } }), await journal.countDocuments());
} finally {
  await db.disconnect();
}
