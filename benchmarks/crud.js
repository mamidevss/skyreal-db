import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { SkyrealDB } from "skyreal-db";

const size = Number(process.argv[2] ?? 10000);
if (!Number.isSafeInteger(size) || size < 1 || size > 100000) throw new Error("Choose 1 to 100000 documents.");
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "skyreal-benchmark-"));
const db = new SkyrealDB({ path: directory });
try {
  await db.connect();
  const records = db.collection("records");
  const data = Array.from({ length: size }, (_, serial) => ({ serial, category: "group-" + (serial % 10) }));
  let start = performance.now();
  await records.insertMany(data);
  console.log({ documents: size, batchInsertMs: performance.now() - start });
  start = performance.now();
  for (let serial = 0; serial < 100; serial++) await records.findOne({ serial });
  console.log({ scanReadMs: performance.now() - start });
  await records.createIndex("serial", { unique: true });
  start = performance.now();
  for (let serial = 0; serial < 100; serial++) await records.findOne({ serial });
  console.log({ indexedReadMs: performance.now() - start });
} finally {
  await db.disconnect();
  await fs.rm(directory, { recursive: true, force: true });
}
