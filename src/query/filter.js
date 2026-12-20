import { check, equal, fieldPath, get, list, object, own, plain } from "../utils/value.js";
import { pattern } from "../validation/pattern.js";

export function compare(left, right) {
  if (left instanceof Date && right instanceof Date) return Math.sign(left.getTime() - right.getTime());
  if (typeof left !== typeof right || !["number", "string", "boolean"].includes(typeof left)) return undefined;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function equality(expression) {
  if (expression instanceof RegExp) return [];
  if (!plain(expression) || !Object.keys(expression).some(key => key.startsWith("$"))) return [expression];
  return own(expression, "$eq") ? [expression.$eq] : [];
}

export function condition(expression) {
  if (expression instanceof RegExp) return regexCondition(expression);
  if (!plain(expression) || !Object.keys(expression).some(key => key.startsWith("$"))) {
    return value => equal(value, expression);
  }
  const predicates = Object.entries(expression).map(([operator, expected]) => {
    switch (operator) {
      case "$eq": return value => equal(value, expected);
      case "$ne": return value => !equal(value, expected);
      case "$gt": return value => compare(value, expected) === 1;
      case "$gte": return value => [0, 1].includes(compare(value, expected));
      case "$lt": return value => compare(value, expected) === -1;
      case "$lte": return value => [-1, 0].includes(compare(value, expected));
      case "$exists":
        check(typeof expected === "boolean", "$exists expects a Boolean");
        return value => (value !== undefined) === expected;
      case "$in":
      case "$nin": {
        const choices = list(expected).map(item => item instanceof RegExp ? regexCondition(item) : value => equal(value, item));
        return value => {
          const found = choices.some(test => test(value) || (Array.isArray(value) && value.some(test)));
          return operator === "$in" ? found : !found;
        };
      }
      case "$regex": return regexCondition(expected);
      case "$all": {
        const tests = list(expected).map(item => item instanceof RegExp ? regexCondition(item) : value => equal(value, item));
        return value => Array.isArray(value) && tests.length > 0 && tests.every(test => value.some(test));
      }
      case "$elemMatch": {
        object(expected);
        const keys = Object.keys(expected);
        const fieldMode = keys.some(key => !key.startsWith("$") || ["$and", "$or", "$nor"].includes(key));
        const test = fieldMode ? filter(expected) : condition(expected);
        return value => Array.isArray(value) && value.some(test);
      }
      default: check(false, "Unsupported query operator: " + operator);
    }
  });
  return value => predicates.every(test => test(value));
}

function regexCondition(expression) {
  const test = pattern(expression);
  return value => Array.isArray(value) ? value.some(test) : test(value);
}

export function filter(expression = {}) {
  return compileFilter(expression, 0);
}

function compileFilter(expression, depth) {
  check(depth < 32, "Query nesting limit exceeded");
  const predicates = Object.entries(object(expression)).map(([key, value]) => {
    if (key.startsWith("$")) {
      check(["$and", "$or", "$nor"].includes(key), "Unsupported logical operator: " + key);
      check(list(value).length > 0, key + " expects at least one filter");
      const tests = value.map(item => compileFilter(item, depth + 1));
      if (key === "$and") return document => tests.every(test => test(document));
      if (key === "$or") return document => tests.some(test => test(document));
      return document => !tests.some(test => test(document));
    }
    fieldPath(key);
    const test = condition(value);
    return document => test(get(document, key));
  });
  return document => plain(document) && predicates.every(test => test(document));
}
