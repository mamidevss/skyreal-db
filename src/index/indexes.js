import { check, fieldPath, get, keyOf, own } from "../utils/value.js";
import { equality } from "../query/filter.js";

export function rebuild(collection) {
  const indexes = new Map();
  for (const [field, options] of collection.definitions) {
    fieldPath(field);
    check(field !== "_id" && typeof options.unique === "boolean", "Invalid index definition");
    indexes.set(field, new Map());
  }
  for (const [id, document] of collection.documents) {
    for (const [field, buckets] of indexes) {
      const value = get(document, field);
      if (value === undefined) continue;
      const key = keyOf(value);
      const ids = buckets.get(key) ?? new Set();
      check(!collection.definitions.get(field).unique || ids.size === 0, "Duplicate indexed value for " + field, "DUPLICATE_KEY");
      ids.add(id);
      buckets.set(key, ids);
    }
  }
  collection.indexes = indexes;
}

export function candidates(collection, query) {
  if (own(query, "_id")) {
    const values = equality(query._id);
    if (values.length) {
      const document = collection.documents.get(values[0]);
      return document ? [document] : [];
    }
  }
  let smallest;
  for (const [field, buckets] of collection.indexes) {
    if (!own(query, field)) continue;
    const values = equality(query[field]);
    if (!values.length || values[0] === undefined) continue;
    const ids = buckets.get(keyOf(values[0]));
    if (!ids) return [];
    if (!smallest || ids.size < smallest.size) smallest = ids;
  }
  return smallest ? Array.from(smallest, id => collection.documents.get(id)) : collection.documents.values();
}

export const emptyCollection = () => ({ documents: new Map(), definitions: new Map(), indexes: new Map() });
