import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Mixed, Schema, SkyrealDB } from "skyreal-db";

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "skyreal-test-"));
  const db = new SkyrealDB({ path: path.join(directory, "db") });
  t.after(async () => {
    await db.disconnect();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, db };
}

test("schema, CRUD, projections and persisted dates", async t => {
  const { db } = await fixture(t);
  await db.connect();
  const schema = new Schema({
    username: { type: String, required: true, minLength: 2, maxLength: 10, match: /^[a-z]+$/i },
    age: { type: Number, default: 18, min: 0, max: 120, validate: Number.isInteger },
    premium: { type: Boolean, default: false },
    tier: { type: String, enum: ["free", "gold"], default: "free" },
    joined: { type: Date, default: () => new Date("2026-01-02Z") },
    profile: { type: { country: { type: String, required: true } }, required: true },
    labels: [String],
    data: Mixed,
    extra: Object
  });
  const users = db.model("users", schema);
  const user = await users.create({ username: "Skyreal", profile: { country: "TR" }, labels: ["one"], data: null, extra: {} });
  assert.match(user._id, /^[a-f0-9-]{36}$/);
  assert.equal(user.age, 18);
  assert.equal(user.premium, false);
  await assert.rejects(users.create({ username: "x", profile: { country: "TR" } }), { code: "VALIDATION" });
  await assert.rejects(users.create({ username: "Other", age: 20.5, profile: { country: "TR" } }), { code: "VALIDATION" });
  await assert.rejects(users.insertMany([{ username: "Second", profile: { country: "TR" } }, { username: "Third" }]), { code: "VALIDATION" });
  await assert.rejects(users.updateOne({}, { $set: { _id: "different" } }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(users.updateOne({}, { $unset: { username: 1 } }), { code: "VALIDATION" });
  assert.equal(await users.countDocuments(), 1);
  assert.equal(await users.exists({ username: "Skyreal" }), true);
  assert.deepEqual(await users.find({ age: { $gte: 18 } }).sort({ age: 1 }).limit(2).select({ username: 1, _id: 0 }),
    [{ username: "Skyreal" }]);
  assert.equal((await users.findOneAndUpdate({ _id: user._id }, { $set: { premium: true } }, { returnDocument: "before" })).premium, false);
  await db.disconnect();
  await db.connect();
  const loaded = await users.findById(user._id);
  assert.equal(loaded.joined.toISOString(), "2026-01-02T00:00:00.000Z");
  assert.equal(loaded.premium, true);
  loaded.profile.country = "DE";
  assert.equal((await users.findById(user._id)).profile.country, "TR");
  assert.equal((await users.findOneAndDelete({ _id: user._id }))._id, user._id);
  assert.equal(await users.findOne(), null);
});

test("filters, operators, pagination, aggregation and bulk output", async t => {
  const { db } = await fixture(t);
  await db.connect();
  const rows = db.collection("rows");
  await rows.insertMany([
    { _id: "a", name: "Ada", points: 3, tags: ["x", "y"], items: [{ score: 4 }], group: "one" },
    { _id: "b", name: "Bob", points: 1, tags: ["z"], items: [1, 3], group: "one" },
    { _id: "c", name: "Clara", points: 8, tags: ["x"], group: "two" }
  ]);
  const ids = async query => (await rows.find(query)).map(row => row._id);
  assert.deepEqual(await ids({ $and: [{ points: { $gt: 1, $lte: 8 } }, { $or: [{ name: { $regex: /^a/i } }, { tags: { $in: ["x"] } }] }] }), ["a", "c"]);
  assert.deepEqual(await ids({ $nor: [{ points: { $eq: 3 } }, { points: { $lt: 3 } }] }), ["c"]);
  assert.deepEqual(await ids({ tags: { $all: ["x", "y"], $nin: ["z"] }, name: { $ne: "Bob" }, items: { $exists: true, $elemMatch: { score: { $gte: 4 } } } }), ["a"]);
  assert.deepEqual(await ids({ items: { $elemMatch: { $gt: 2 } } }), ["b"]);
  assert.deepEqual(await ids({ items: { $exists: false } }), ["c"]);
  assert.equal((await rows.find().sort({ points: -1 }).skip(1).limit(1))[0]._id, "a");
  assert.equal((await rows.paginate({}, { page: 2, pageSize: 2, sort: { points: 1 } })).items[0]._id, "c");
  assert.deepEqual(await rows.distinct("tags"), ["x", "y", "z"]);
  assert.deepEqual(await rows.aggregate([{ $match: { points: { $gte: 1 } } }, { $group: { _id: "$group", total: { $sum: "$points" }, average: { $avg: "$points" } } }, { $sort: { total: 1 } }]),
    [{ _id: "one", total: 4, average: 2 }, { _id: "two", total: 8, average: 8 }]);
  await rows.updateOne({ _id: "a" }, { $inc: { points: 2 }, $push: { tags: { $each: ["z", "z"] } }, $set: { "profile.city": "A" } });
  await rows.updateOne({ _id: "a" }, { $mul: { points: 2 }, $addToSet: { tags: { $each: ["z", "m"] } } });
  await rows.updateOne({ _id: "a" }, { $min: { points: 9 }, $pull: { tags: "z" } });
  await rows.updateOne({ _id: "a" }, { $max: { points: 12 }, $pop: { tags: -1 }, $unset: { profile: 1 } });
  assert.deepEqual(await rows.findById("a").select({ points: 1, tags: 1, _id: 0 }), { points: 12, tags: ["y", "m"] });
  const results = await rows.bulkWrite([
    { insertOne: { document: { _id: "d", points: 0 } } },
    { updateMany: { filter: { points: { $gte: 1 } }, update: { $set: { active: true } } } },
    { deleteOne: { filter: { _id: "b" } } }
  ]);
  assert.equal(results.insertedCount, 1);
  assert.equal(results.modifiedCount, 3);
  assert.equal(results.deletedCount, 1);
  assert.equal((await rows.deleteMany({ active: true })).deletedCount, 2);
  assert.deepEqual(await rows.aggregate([{ $count: "total" }]), [{ total: 1 }]);
});

test("atomic batches, indexed equality, transaction isolation and backup", async t => {
  const { db, directory } = await fixture(t);
  await db.connect();
  const rows = db.collection("rows");
  await rows.createIndex("key", { unique: true });
  await rows.create({ _id: "a", key: "A", balance: 0 });
  await rows.bulkWrite([
    { updateOne: { filter: { key: "A" }, update: { $set: { key: "B" } } } },
    { updateOne: { filter: { key: "B" }, update: { $set: { key: "C" } } } }
  ]);
  assert.equal((await rows.findOne({ key: "C" }))._id, "a");
  await assert.rejects(rows.insertMany([{ key: "D" }, { key: "C" }]), { code: "DUPLICATE_KEY" });
  assert.equal(await rows.exists({ key: "D" }), false);
  const other = new SkyrealDB({ path: db.path });
  await assert.rejects(other.connect(), { code: "LOCKED" });
  let escaped;
  await assert.rejects(db.transaction(async tx => {
    escaped = tx.collection("rows");
    await escaped.updateOne({}, { $set: { balance: 100 } });
    await tx.collection("ledger").create({ amount: 100 });
    throw new Error("rollback");
  }), /rollback/);
  await assert.rejects(escaped.countDocuments(), { code: "TRANSACTION" });
  assert.equal(await db.collection("ledger").countDocuments(), 0);
  assert.equal((await rows.findById("a")).balance, 0);
  await db.transaction(async tx => {
    await assert.rejects(rows.countDocuments(), { code: "TRANSACTION" });
    const draft = tx.collection("rows");
    await draft.updateOne({}, { $inc: { balance: 2 } });
    assert.equal((await draft.findById("a")).balance, 2);
    await tx.collection("ledger").create({ amount: 2 });
  });
  await Promise.all(Array.from({ length: 10 }, () => rows.updateOne({}, { $inc: { balance: 1 } })));
  assert.equal((await rows.findById("a")).balance, 12);
  const backup = path.join(directory, "backup.sky");
  await assert.rejects(db.backup(path.join(db.path, ".locks", "1.released")), { code: "INVALID_ARGUMENT" });
  await db.backup(backup);
  await assert.rejects(db.backup(backup), { code: "EEXIST" });
  await rows.deleteMany({});
  await db.restore(backup);
  assert.equal((await rows.findOne({ key: "C" })).balance, 12);
  assert.equal((await rows.listIndexes())[1].unique, true);
  assert.equal(await rows.dropIndex("key"), true);
  await db.sync();
});

test("process termination leaves a recoverable atomic journal and stale lock", { timeout: 15000 }, async t => {
  const { db } = await fixture(t);
  const worker = fork(fileURLToPath(new URL("./fixtures/crash.js", import.meta.url)), [db.path]);
  const exit = once(worker, "exit");
  try {
    const ready = await Promise.race([once(worker, "message"), exit.then(() => assert.fail("Worker exited before commit"))]);
    assert.equal(ready[0], "committed");
    await assert.rejects(db.connect(), { code: "LOCKED" });
  } finally {
    worker.kill("SIGKILL");
    await exit;
  }
  await db.connect();
  assert.equal((await db.collection("accounts").findById("first")).amount, 7);
  assert.equal((await db.collection("transfers").findById("second")).amount, 7);
  await db.disconnect();
  await fs.appendFile(path.join(db.path, "state.sky"), "invalid");
  await assert.rejects(db.connect(), { code: "CORRUPT_DATA" });
});
