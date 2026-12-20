import { SkyrealDB } from "skyreal-db";

const db = new SkyrealDB({ path: "./database" });
await db.connect();
try {
  const User = db.model("users", {
    username: { type: String, required: true },
    age: { type: Number, default: 18 },
    premium: { type: Boolean, default: false }
  });
  await User.create({ username: "Skyreal", age: 20 });
  console.log(await User.find({ age: { $gte: 18 } }));
  await User.updateOne({ username: "Skyreal" }, { $set: { premium: true } });
} finally {
  await db.disconnect();
}
