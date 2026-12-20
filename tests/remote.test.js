import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SkyrealClient, SkyrealDB, SkyrealServer } from "skyreal-db";

test("authenticated HTTP, scopes, validation, Date and rate limits", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "skyreal-http-"));
  const db = new SkyrealDB({ path: directory });
  await db.connect();
  const token = () => randomBytes(32).toString("base64url");
  const owner = token();
  const reader = token();
  const server = new SkyrealServer(db, {
    port: 0, maxBodyBytes: 4096, rateLimit: { max: 14 },
    tokens: [{ token: owner, permissions: ["admin"] }, { token: reader, permissions: ["read"], collections: ["users"] }]
  });
  t.after(async () => {
    await server.stop();
    await db.disconnect();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const { port } = await server.start();
  const url = "http://127.0.0.1:" + port;
  const client = new SkyrealClient({ url, token: owner });
  const readOnly = new SkyrealClient({ url, token: reader });
  const model = client.collection("users");
  db.model("users", { name: { type: String, required: true } });
  assert.deepEqual(await client.health(), { status: "ok" });
  await assert.rejects(new SkyrealClient({ url }).collection("users").countDocuments(), { code: "UNAUTHORIZED" });
  await assert.rejects(readOnly.collection("secrets").find().exec(), { code: "FORBIDDEN" });
  await assert.rejects(readOnly.collection("users").create({ name: "No" }), { code: "FORBIDDEN" });
  await assert.rejects(model.create({ name: 42 }), { code: "VALIDATION" });
  const date = new Date("2026-01-01Z");
  const user = await model.create({ name: "Skyreal", date });
  assert.deepEqual(user.date, date);
  assert.deepEqual(await readOnly.collection("users").find({ name: { $regex: /^sky/i } }).select({ name: 1, _id: 0 }),
    [{ name: "Skyreal" }]);
  const endpoint = url + "/v1/collections/users/create";
  const headers = { Authorization: "Bearer " + owner, "Content-Type": "application/json" };
  assert.equal((await fetch(endpoint, { method: "POST", headers, body: "{" })).status, 400);
  assert.equal((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ args: [{ name: "x".repeat(6000) }] }) })).status, 413);
  assert.equal((await fetch(endpoint, { method: "POST", headers, body: '{"args":[{"__proto__":{"x":1}}]}' })).status, 400);
  assert.equal((await fetch(endpoint, { method: "POST", headers, body: '{"args":[{"name":"Direct"}]}' })).status, 200);
  assert.equal((await fetch(url + "/v1/collections/users/constructor", { method: "POST", headers })).status, 404);
  assert.equal(await model.countDocuments(), 2);
  assert.equal((await model.findById(user._id)).name, "Skyreal");
  await assert.rejects(model.countDocuments(), { code: "RATE_LIMIT" });
});

test("explicit anonymous loopback profile", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "skyreal-anon-"));
  const db = new SkyrealDB({ path: directory });
  await db.connect();
  const server = new SkyrealServer(db, { port: 0, allowAnonymous: true });
  t.after(async () => {
    await server.stop();
    await db.disconnect();
    await fs.rm(directory, { recursive: true, force: true });
  });
  assert.throws(() => new SkyrealServer(db, { host: "0.0.0.0", allowAnonymous: true }));
  assert.throws(() => new SkyrealServer(db, { host: "0.0.0.0" }));
  const { port } = await server.start();
  const client = new SkyrealClient({ url: "http://127.0.0.1:" + port });
  await client.collection("items").create({ test: true });
  assert.equal(await client.collection("items").exists({ test: true }), true);
});
