import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

export async function syncDirectory(directory) {
  if (process.platform === "win32") return;
  const handle = await fs.open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function atomicWrite(target, data, { exclusive = false } = {}) {
  const directory = path.dirname(target);
  const temporary = path.join(directory, ".skyreal-" + randomUUID() + ".tmp");
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (exclusive) await fs.link(temporary, target);
    else await fs.rename(temporary, target);
    await syncDirectory(directory);
  } finally {
    await fs.unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}

export async function readOptional(file) {
  try { return await fs.readFile(file, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}
