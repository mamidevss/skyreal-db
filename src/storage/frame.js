import { createHash, randomUUID } from "node:crypto";
import { check, fieldPath, integer, list, object, pack, SkyrealError, unpack } from "../utils/value.js";
import { emptyCollection, rebuild } from "../index/indexes.js";

const digest = text => createHash("sha256").update(text).digest("hex");
export const collectionName = name => {
  check(typeof name === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(name), "Invalid collection name");
  return name;
};
export const documentId = id => {
  check(typeof id === "string" && id.length > 0 && id.length <= 256, "Invalid document ID");
  return id;
};

export const emptyState = () => ({ id: randomUUID(), revision: 0, collections: new Map() });

export function cloneCollection(collection) {
  return {
    documents: new Map(collection.documents),
    definitions: new Map(collection.definitions),
    indexes: collection.indexes
  };
}

export function encode(state) {
  const collections = Array.from(state.collections, ([name, data]) => [
    name, Array.from(data.definitions), Array.from(data.documents.values(), document => pack(document))
  ]);
  const payload = JSON.stringify([state.id, state.revision, collections]);
  return JSON.stringify({ format: "skyreal-db/1", checksum: digest(payload), payload }) + "\n";
}

export function decode(text) {
  try {
    const frame = JSON.parse(text);
    check(frame?.format === "skyreal-db/1" && typeof frame.payload === "string" &&
      digest(frame.payload) === frame.checksum, "Database checksum mismatch");
    const [id, revision, collections] = list(JSON.parse(frame.payload));
    check(typeof id === "string" && /^[0-9a-f-]{36}$/.test(id), "Invalid database ID");
    integer(revision);
    const state = { id, revision, collections: new Map() };
    for (const entry of list(collections)) {
      const [name, indexes, documents] = list(entry);
      check(entry.length === 3 && !state.collections.has(collectionName(name)), "Duplicate or invalid collection");
      const collection = emptyCollection();
      for (const definition of list(indexes)) {
        const [field, options] = list(definition);
        fieldPath(field);
        check(definition.length === 2 && !collection.definitions.has(field) &&
          typeof object(options).unique === "boolean", "Invalid index definition");
        collection.definitions.set(field, { unique: options.unique });
      }
      for (const value of list(documents)) {
        const document = object(unpack(value));
        const id = documentId(document._id);
        check(!collection.documents.has(id), "Duplicate ID");
        collection.documents.set(id, document);
      }
      rebuild(collection);
      state.collections.set(name, collection);
    }
    return state;
  } catch (cause) {
    throw new SkyrealError("CORRUPT_DATA", "Cannot read database frame", { cause });
  }
}
