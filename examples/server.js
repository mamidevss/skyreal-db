import { readFile } from "node:fs/promises";
import { SkyrealDB, SkyrealServer } from "skyreal-db";

const token = process.env.SKYREAL_TOKEN;
if (!token) throw new Error("Set SKYREAL_TOKEN to a random token of at least 32 characters.");
const secure = process.env.SKYREAL_TLS_KEY && process.env.SKYREAL_TLS_CERT;
const tls = secure ? {
  key: await readFile(process.env.SKYREAL_TLS_KEY),
  cert: await readFile(process.env.SKYREAL_TLS_CERT)
} : undefined;
const db = new SkyrealDB({ path: "./data/api" });
await db.connect();
db.model("users", { username: { type: String, required: true }, createdAt: { type: Date, default: () => new Date() } });
try {
  const server = new SkyrealServer(db, {
    host: process.env.SKYREAL_HOST ?? "127.0.0.1",
    port: Number(process.env.SKYREAL_PORT ?? 4000),
    tls,
    tokens: [{ token, permissions: ["admin"], collections: ["users"] }]
  });
  const address = await server.start();
  console.log("Listening on " + address.address + ":" + address.port);
  const stop = async () => { await server.stop(); await db.disconnect(); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch (error) {
  await db.disconnect();
  throw error;
}
