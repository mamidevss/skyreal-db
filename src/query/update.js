import { check, copy, equal, fieldPath, get, list, object, own, plain, set, unset } from "../utils/value.js";
import { compare, condition, filter } from "./filter.js";

const operators = new Set(["$set", "$unset", "$inc", "$mul", "$push", "$pull", "$addToSet", "$pop", "$min", "$max"]);

function number(value) {
  check(typeof value === "number" && Number.isFinite(value), "Expected finite number");
  return value;
}

export function updater(update) {
  const entries = Object.entries(object(update));
  check(entries.length > 0, "Update cannot be empty");
  const paths = [];
  const operations = [];
  for (const [operator, fields] of entries) {
    check(operators.has(operator), "Unsupported update operator: " + operator);
    for (const [path, argument] of Object.entries(object(fields))) {
      check(fieldPath(path)[0] !== "_id", "_id is immutable");
      check(!paths.some(other => path === other || path.startsWith(other + ".") || other.startsWith(path + ".")), "Overlapping update paths");
      paths.push(path);
      operations.push([path, operation(operator, argument)]);
    }
  }
  return original => {
    const next = copy(original);
    for (const [path, run] of operations) {
      const value = run(get(next, path));
      if (value === undefined) unset(next, path);
      else set(next, path, value);
    }
    return next;
  };
}

function operation(operator, argument) {
  switch (operator) {
    case "$set": return () => copy(argument);
    case "$unset": return () => undefined;
    case "$inc":
    case "$mul": {
      const amount = number(argument);
      return value => {
        const current = value === undefined ? 0 : number(value);
        return number(operator === "$inc" ? current + amount : current * amount);
      };
    }
    case "$min":
    case "$max": {
      check(compare(argument, argument) === 0, "Expected a comparable value");
      return value => {
        if (value === undefined) return copy(argument);
        const comparison = compare(value, argument);
        check(comparison !== undefined, "Incompatible comparison types");
        return comparison === (operator === "$min" ? 1 : -1) ? copy(argument) : value;
      };
    }
    case "$push":
    case "$addToSet": {
      const values = plain(argument) && own(argument, "$each") ? list(argument.$each) : [argument];
      if (plain(argument) && own(argument, "$each")) check(Object.keys(argument).length === 1, "Unsupported array modifier");
      return value => {
        const result = value === undefined ? [] : list(value);
        for (const item of values) if (operator === "$push" || !result.some(entry => equal(entry, item))) result.push(copy(item));
        return result;
      };
    }
    case "$pop":
      check(argument === 1 || argument === -1, "$pop expects 1 or -1");
      return value => {
        if (value === undefined) return value;
        if (argument === 1) list(value).pop();
        else list(value).shift();
        return value;
      };
    case "$pull": {
      const test = plain(argument) && Object.keys(argument).some(key => !key.startsWith("$") ||
        ["$and", "$or", "$nor"].includes(key)) ? filter(argument) : condition(argument);
      return value => value === undefined ? value : list(value).filter(item => !test(item));
    }
  }
}
