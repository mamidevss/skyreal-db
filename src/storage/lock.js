import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { check, SkyrealError } from "../utils/value.js";
import { atomicWrite } from "./atomic.js";

function running(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

export async function acquire(directory) {
  const records = path.join(directory, ".locks");
  await fs.mkdir(records, { mode: 0o700, recursive: true });
  const host = os.hostname();
  for (let attempt = 0; attempt < 32; attempt++) {
    const names = new Set(await fs.readdir(records));
    let generation = 0n;
    for (const name of names) {
      if (/^[1-9][0-9]*\.lock$/.test(name)) {
        const number = BigInt(name.slice(0, -5));
        if (number > generation) generation = number;
      }
    }
    if (generation > 0n && !names.has(generation + ".released")) {
      let owner;
      try { owner = JSON.parse(await fs.readFile(path.join(records, generation + ".lock"), "utf8")); }
      catch (cause) { throw new SkyrealError("LOCKED", "Unreadable lock owner", { cause }); }
      check(owner?.host === host && Number.isSafeInteger(owner.pid) && owner.pid > 0 && !running(owner.pid),
        "Database is locked by another connection", "LOCKED");
    }
    const next = generation + 1n;
    try {
      await atomicWrite(path.join(records, next + ".lock"), JSON.stringify({ host, pid: process.pid }), { exclusive: true });
    } catch (error) {
      if (error.code === "EEXIST") continue;
      throw error;
    }
    return async () => {
      try { await atomicWrite(path.join(records, next + ".released"), "", { exclusive: true }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    };
  }
  throw new SkyrealError("LOCKED", "Database lock is contended");
}
