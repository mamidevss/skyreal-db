const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { SkyrealDB, Schema, Mixed } = require("skyreal-db");

test("CommonJS package entry performs a durable round trip", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "skyreal-cjs-"));
  const db = new SkyrealDB({ path: directory });
  t.after(async () => {
    await db.disconnect();
    await fs.rm(directory, { recursive: true, force: true });
  });
  await db.connect();
  assert.equal(Schema.Mixed, Mixed);
  const records = db.model("records", new Schema({ value: { type: Number, default: 1 } }));
  const { _id } = await records.create({});
  await db.disconnect();
  await db.connect();
  assert.equal((await records.findById(_id)).value, 1);
});
