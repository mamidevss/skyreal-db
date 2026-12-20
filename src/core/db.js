import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { Engine } from "../engine/engine.js";
import { Model } from "../model/model.js";
import { Schema } from "../schema/schema.js";
import { cloneCollection, collectionName } from "../storage/frame.js";
import { emptyCollection, rebuild } from "../index/indexes.js";
import { readBackup, writeBackup } from "../backup/backup.js";
import { check, object } from "../utils/value.js";

export class SkyrealDB {
  #engine = new Engine();
  #path;
  #phase = "closed";
  #tail = Promise.resolve();
  #schemas = new Map();
  #context = new AsyncLocalStorage();
  #access = {
    read: (name, run) => this.#enqueue(() => run(this.#engine.state.collections.get(name) ?? emptyCollection())),
    write: (name, run) => this.#enqueue(async () => {
      const collections = new Map(this.#engine.state.collections);
      const result = this.#write(collections, name, run);
      await this.#engine.commit(collections);
      return result;
    })
  };

  constructor(options) {
    object(options);
    check(typeof options.path === "string" && options.path.length > 0, "Database path is required");
    this.#path = path.resolve(options.path);
  }

  get connected() { return this.#phase === "open" && !this.#engine.failed; }
  get path() { return this.#path; }

  #outsideTransaction() {
    check(!this.#context.getStore(), "Use the transaction handle inside a transaction", "TRANSACTION");
  }

  #enqueue(run) {
    this.#outsideTransaction();
    check(this.connected, "Database is not connected", "NOT_CONNECTED");
    const result = this.#tail.then(() => {
      check(!this.#engine.failed, "Reopen the database after an I/O error", "IO_ERROR");
      return run();
    });
    this.#tail = result.catch(() => {});
    return result;
  }

  async connect() {
    this.#outsideTransaction();
    if (this.connected) return this;
    check(this.#phase === "closed", "Database lifecycle operation already in progress or connection needs closing");
    this.#phase = "opening";
    try {
      await this.#engine.open(this.#path);
      this.#phase = "open";
      return this;
    } catch (error) {
      this.#phase = "closed";
      throw error;
    }
  }

  async disconnect() {
    this.#outsideTransaction();
    if (this.#phase === "closed") return;
    check(this.#phase === "open", "Database lifecycle operation already in progress");
    this.#phase = "closing";
    try {
      await this.#tail;
      if (!this.#engine.failed) await this.#engine.sync();
    } finally {
      try {
        await this.#engine.release();
        this.#phase = "closed";
      } catch (error) {
        this.#phase = "open";
        throw error;
      }
    }
  }

  #lookup(name, access) {
    return new Model(collectionName(name), access, () => this.#schemas.get(name)?.schema);
  }

  model(name, definition) {
    this.#outsideTransaction();
    collectionName(name);
    if (definition !== undefined) {
      const existing = this.#schemas.get(name);
      check(!existing || existing.definition === definition, "A schema is already registered for " + name);
      if (!existing) this.#schemas.set(name, { definition, schema: definition instanceof Schema ? definition : new Schema(definition) });
    }
    return this.#lookup(name, this.#access);
  }

  collection(name) { return this.model(name); }
  async listCollections() { return this.#enqueue(() => Array.from(this.#engine.state.collections.keys())); }
  async sync() { return this.#enqueue(() => this.#engine.sync()); }

  #write(collections, name, run) {
    const existing = collections.get(name);
    const draft = existing ? cloneCollection(existing) : emptyCollection();
    const result = run(draft);
    rebuild(draft);
    collections.set(name, draft);
    return result;
  }

  async transaction(callback) {
    check(typeof callback === "function", "Transaction callback is required");
    return this.#enqueue(async () => {
      const collections = new Map(this.#engine.state.collections);
      let active = true;
      let changed = false;
      const assertActive = () => check(active && this.#context.getStore() === access, "Transaction is closed or out of scope", "TRANSACTION");
      const access = {
        read: (name, run) => {
          assertActive();
          return run(collections.get(name) ?? emptyCollection());
        },
        write: (name, run) => {
          assertActive();
          const result = this.#write(collections, name, run);
          changed = true;
          return result;
        }
      };
      const collection = name => {
        assertActive();
        return this.#lookup(name, access);
      };
      let result;
      try {
        result = await this.#context.run(access, () => callback(Object.freeze({ model: collection, collection })));
      } finally {
        active = false;
      }
      if (changed) await this.#engine.commit(collections);
      return result;
    });
  }

  async backup(destination) { return this.#enqueue(() => writeBackup(destination, this.#engine.state, this.#engine.root)); }

  async restore(source) {
    return this.#enqueue(async () => {
      const { collections } = await readBackup(source);
      for (const [name, { documents }] of collections) {
        const entry = this.#schemas.get(name);
        if (entry) for (const document of documents.values()) entry.schema.parse(document, { defaults: false });
      }
      await this.#engine.commit(collections);
      return { collections: collections.size, revision: this.#engine.state.revision };
    });
  }
}
