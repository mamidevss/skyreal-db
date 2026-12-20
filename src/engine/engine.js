import fs from "node:fs/promises";
import path from "node:path";
import { check, integer, SkyrealError } from "../utils/value.js";
import { acquire } from "../storage/lock.js";
import { atomicWrite, readOptional, syncDirectory } from "../storage/atomic.js";
import { decode, emptyState, encode } from "../storage/frame.js";

export class Engine {
  #release;
  #checkpoint;
  #wal;
  #dirty = false;
  failed = false;
  state;

  async open(directory) {
    const created = await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const root = await fs.realpath(directory);
    if (created) {
      const highest = await fs.realpath(created);
      for (let current = root; ; current = path.dirname(current)) {
        const parent = path.dirname(current);
        await syncDirectory(parent);
        if (current === highest || parent === current) break;
      }
    }
    this.root = root;
    this.#checkpoint = path.join(root, "state.sky");
    this.#wal = path.join(root, "wal.sky");
    this.#release = await acquire(root);
    try {
      const [snapshot, journal] = await Promise.all([readOptional(this.#checkpoint), readOptional(this.#wal)]);
      check(snapshot !== undefined || journal === undefined, "Checkpoint missing", "CORRUPT_DATA");
      this.state = snapshot === undefined ? emptyState() : decode(snapshot);
      this.failed = false;
      this.#dirty = journal !== undefined || snapshot === undefined;
      if (journal !== undefined) {
        const pending = decode(journal);
        check(pending.id === this.state.id && pending.revision >= this.state.revision &&
          (pending.revision !== this.state.revision || journal === snapshot),
        "Journal conflicts with checkpoint", "CORRUPT_DATA");
        this.state = pending;
      }
      await this.sync();
    } catch (error) {
      await this.release();
      throw error;
    }
  }

  async commit(collections) {
    const revision = integer(this.state.revision + 1);
    const state = { id: this.state.id, revision, collections };
    const frame = encode(state);
    try {
      await atomicWrite(this.#wal, frame);
    } catch (cause) {
      this.failed = true;
      throw new SkyrealError("IO_ERROR", "Commit status is uncertain. Reopen the database before continuing.", { cause });
    }
    this.state = state;
    this.#dirty = true;
  }

  async sync() {
    if (!this.#dirty) return;
    await atomicWrite(this.#checkpoint, encode(this.state));
    await fs.unlink(this.#wal).catch(error => { if (error.code !== "ENOENT") throw error; });
    await syncDirectory(path.dirname(this.#wal));
    this.#dirty = false;
  }

  async release() {
    if (this.#release) await this.#release();
    this.#release = undefined;
  }
}
