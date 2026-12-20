import { check, copy, fieldPath, get, integer, object, set, unset } from "../utils/value.js";
import { compare } from "./filter.js";

export function sorter(spec) {
  const fields = Object.entries(object(spec));
  for (const [key, direction] of fields) {
    fieldPath(key);
    check(direction === 1 || direction === -1, "Sort direction must be 1 or -1");
  }
  return (left, right) => {
    for (const [key, direction] of fields) {
      const a = get(left, key);
      const b = get(right, key);
      const result = a === undefined ? (b === undefined ? 0 : -1) :
        b === undefined ? 1 : (compare(a, b) ?? 0);
      if (result) return result * direction;
    }
    return 0;
  };
}

export function projector(spec) {
  const fields = Object.entries(object(spec));
  const include = fields.filter(([, value]) => value === 1 || value === true).map(([key]) => key);
  const exclude = fields.filter(([, value]) => value === 0 || value === false).map(([key]) => key);
  check(include.length + exclude.length === fields.length, "Projection values must be Boolean, 0 or 1");
  check(!include.length || exclude.every(key => key === "_id"), "Cannot mix inclusion and exclusion");
  for (const [key] of fields) fieldPath(key);
  for (const [key] of fields) {
    check(!fields.some(([other]) => other !== key && other.startsWith(key + ".")), "Overlapping projection paths");
  }
  return document => {
    if (!include.length) {
      const result = copy(document);
      for (const key of exclude) unset(result, key);
      return result;
    }
    const result = {};
    const keys = exclude.includes("_id") || include.includes("_id") ? include : ["_id", ...include];
    for (const key of keys) {
      const value = get(document, key);
      if (value !== undefined) set(result, key, copy(value));
    }
    return result;
  };
}

export function queryOptions(options) {
  object(options);
  check(Object.keys(options).every(key => ["sort", "skip", "limit", "select"].includes(key)), "Unknown query option");
  const sort = options.sort === undefined ? null : sorter(options.sort);
  const select = options.select === undefined ? document => copy(document) : projector(options.select);
  const skip = integer(options.skip ?? 0);
  const limit = integer(options.limit ?? Number.MAX_SAFE_INTEGER);
  return { sort, select, skip, limit };
}

export class Query {
  #execute;
  #options;

  constructor(execute, options = {}) {
    this.#execute = execute;
    this.#options = options;
  }

  #with(patch) { return new Query(this.#execute, { ...this.#options, ...patch }); }
  sort(sort) { return this.#with({ sort }); }
  limit(limit) { return this.#with({ limit }); }
  skip(skip) { return this.#with({ skip }); }
  select(select) { return this.#with({ select }); }
  async exec() { return this.#execute(this.#options); }
  then(resolve, reject) { return this.exec().then(resolve, reject); }
  catch(reject) { return this.exec().catch(reject); }
  finally(settle) { return this.exec().finally(settle); }
}
