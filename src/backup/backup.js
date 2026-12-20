import fs from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "../storage/atomic.js";
import { decode, encode } from "../storage/frame.js";
import { check } from "../utils/value.js";

export async function writeBackup(destination, state, root) {
  check(typeof destination === "string" && destination.length > 0, "Expected backup path");
  const target = path.resolve(destination);
  const parent = await fs.realpath(path.dirname(target));
  const file = path.join(parent, path.basename(target));
  const relative = path.relative(root, file);
  check(path.isAbsolute(relative) || relative.split(path.sep)[0] === "..", "Backup must be outside the active data directory");
  await atomicWrite(file, encode(state), { exclusive: true });
  return { path: file, revision: state.revision };
}

export async function readBackup(source) {
  check(typeof source === "string" && source.length > 0, "Expected backup path");
  return decode(await fs.readFile(source, "utf8"));
}
