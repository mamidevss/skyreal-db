import { isDeepStrictEqual } from "node:util";

export class SkyrealError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "SkyrealError";
    this.code = code;
  }
}

export function check(condition, message, code = "INVALID_ARGUMENT") {
  if (!condition) throw new SkyrealError(code, message);
}

export const own = (object, key) => Object.hasOwn(object, key);
export const plain = value => value !== null && typeof value === "object" &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
export const equal = (left, right) => isDeepStrictEqual(left, right);
export const safeKey = key => key.length > 0 && !["__proto__", "prototype", "constructor"].includes(key) && !key.includes("\0");
export const fieldPath = key => {
  check(typeof key === "string" && key.length <= 512 && key.split(".").every(safeKey), "Invalid field path");
  return key.split(".");
};

export function get(object, key) {
  for (const part of fieldPath(key)) {
    if (object === null || typeof object !== "object" || !own(object, part)) return undefined;
    object = object[part];
  }
  return object;
}

export function set(object, key, value) {
  const parts = fieldPath(key);
  for (const part of parts.slice(0, -1)) {
    if (!own(object, part)) object[part] = {};
    check(plain(object[part]), "Cannot write through a non-object field: " + key);
    object = object[part];
  }
  object[parts.at(-1)] = value;
}

export function unset(object, key) {
  const parts = fieldPath(key);
  for (const part of parts.slice(0, -1)) {
    if (!plain(object) || !own(object, part)) return;
    object = object[part];
  }
  if (plain(object)) delete object[parts.at(-1)];
}

export function pack(value, { regex = false, canonical = false } = {}, depth = 0, seen = new Set()) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    check(Number.isFinite(value), "Expected a finite number");
    return Object.is(value, -0) ? 0 : value;
  }
  if (value instanceof Date) {
    check(Number.isFinite(value.getTime()), "Invalid Date");
    return ["date", value.toISOString()];
  }
  if (regex && value instanceof RegExp) return ["regex", value.source, value.flags];
  check(depth < 64 && (plain(value) || Array.isArray(value)) && !seen.has(value), "Expected an acyclic JSON-compatible value");
  seen.add(value);
  const options = { regex, canonical };
  let encoded;
  if (Array.isArray(value)) {
    encoded = ["array", Array.from(value, item => pack(item, options, depth + 1, seen))];
  } else {
    const keys = Object.keys(value);
    if (canonical) keys.sort();
    encoded = ["object", keys.map(key => {
      check(safeKey(key), "Invalid object key: " + key);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      check(own(descriptor, "value"), "Accessor properties are unsupported");
      return [key, pack(descriptor.value, options, depth + 1, seen)];
    })];
  }
  seen.delete(value);
  return encoded;
}

export function unpack(value, { regex = false } = {}, depth = 0) {
  if (value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value)) return value;
  check(depth < 64 && Array.isArray(value), "Invalid encoded value");
  const [tag, data, flags] = value;
  const decode = item => unpack(item, { regex }, depth + 1);
  if (tag === "date" && value.length === 2 && typeof data === "string") {
    const date = new Date(data);
    check(Number.isFinite(date.getTime()) && date.toISOString() === data, "Invalid encoded Date");
    return date;
  }
  if (tag === "regex" && regex && value.length === 3 && typeof data === "string" && typeof flags === "string") {
    check(data.length <= 256 && /^[imsu]*$/.test(flags), "Invalid regular expression");
    try { return new RegExp(data, flags); } catch { throw new SkyrealError("INVALID_ARGUMENT", "Invalid regular expression"); }
  }
  check(value.length === 2 && Array.isArray(data), "Invalid encoded container");
  if (tag === "array") return data.map(decode);
  check(tag === "object", "Invalid encoded object");
  const object = {};
  for (const entry of data) {
    check(Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" &&
      safeKey(entry[0]) && !own(object, entry[0]), "Invalid encoded object key");
    object[entry[0]] = decode(entry[1]);
  }
  return object;
}

export const copy = (value, options) => unpack(pack(value, options), options);
export const keyOf = value => value === undefined ? "missing" : JSON.stringify(pack(value, { canonical: true }));
export const list = value => {
  check(Array.isArray(value), "Expected an array");
  return value;
};
export const object = value => {
  check(plain(value), "Expected an object");
  return value;
};
export const integer = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => {
  check(Number.isSafeInteger(value) && value >= min && value <= max, "Integer out of range");
  return value;
};
