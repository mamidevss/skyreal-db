import { Mixed, Schema, SkyrealDB } from "skyreal-db";

const db = new SkyrealDB({ path: "./data/schema" });
await db.connect();
try {
  const address = new Schema({ country: { type: String, required: true, minLength: 2, maxLength: 2 } });
  const users = db.model("users", new Schema({
    email: { type: String, required: true, match: /^[^@\s]+@[^@\s]+\.[^@\s]+$/ },
    score: { type: Number, min: 0, max: 100, validate: { validator: Number.isInteger, message: "Use an integer" } },
    roles: { type: [String], default: () => ["member"] },
    joined: { type: Date, default: () => new Date() },
    address,
    metadata: Mixed
  }));
  console.log(await users.create({ email: "dev@example.com", score: 82, address: { country: "TR" }, metadata: { beta: true } }));
} finally {
  await db.disconnect();
}
