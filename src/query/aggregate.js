import { check, copy, fieldPath, get, integer, keyOf, list, object, own, safeKey } from "../utils/value.js";
import { compare, filter } from "./filter.js";
import { projector, sorter } from "./options.js";

const expression = value => {
  if (typeof value === "string" && value.startsWith("$")) {
    const field = value.slice(1);
    fieldPath(field);
    return row => get(row, field) ?? null;
  }
  return () => copy(value);
};

function group(spec) {
  object(spec);
  check(own(spec, "_id"), "$group requires _id");
  const identifier = expression(spec._id);
  const fields = Object.entries(spec).filter(([name]) => name !== "_id").map(([name, formula]) => {
    check(safeKey(name) && !name.includes("."), "Invalid accumulator name");
    const entries = Object.entries(object(formula));
    check(entries.length === 1, "Invalid accumulator specification");
    const [[operator, operand]] = entries;
    check(["$sum", "$avg", "$min", "$max", "$first", "$last", "$push", "$addToSet"].includes(operator), "Unsupported accumulator: " + operator);
    return { name, operator, evaluate: expression(operand) };
  });
  return rows => {
    const groups = new Map();
    for (const row of rows) {
      const id = identifier(row);
      const key = keyOf(id);
      if (!groups.has(key)) groups.set(key, { _id: id, states: fields.map(() => ({ count: 0, sum: 0, value: undefined })) });
      const entry = groups.get(key);
      fields.forEach(({ operator, evaluate }, index) => {
        const state = entry.states[index];
        const value = evaluate(row);
        switch (operator) {
          case "$sum":
          case "$avg":
            if (typeof value === "number") {
              state.sum += value;
              check(Number.isFinite(state.sum), "Accumulator overflow");
              state.count++;
            }
            break;
          case "$min":
          case "$max":
            if (state.value === undefined || compare(value, state.value) === (operator === "$min" ? -1 : 1)) state.value = value;
            break;
          case "$first": if (state.value === undefined) state.value = value; break;
          case "$last": state.value = value; break;
          case "$push": (state.value ??= []).push(value); break;
          case "$addToSet": (state.value ??= new Map()).set(keyOf(value), value); break;
        }
      });
    }
    return Array.from(groups.values(), entry => {
      const output = { _id: entry._id };
      fields.forEach(({ name, operator }, index) => {
        const { value, count, sum } = entry.states[index];
        output[name] = operator === "$sum" ? sum : operator === "$avg" ? (count ? sum / count : null) :
          operator === "$addToSet" ? Array.from(value.values()) : value;
      });
      return output;
    });
  };
}

export function aggregator(pipeline) {
  check(list(pipeline).length <= 64, "Too many aggregate stages");
  const stages = pipeline.map(stage => {
    const entries = Object.entries(object(stage));
    check(entries.length === 1, "Each stage requires one operator");
    const [[operator, argument]] = entries;
    switch (operator) {
      case "$match": { const test = filter(argument); return rows => rows.filter(test); }
      case "$sort": { const compare = sorter(argument); return rows => rows.sort(compare); }
      case "$limit": { const count = integer(argument); return rows => rows.slice(0, count); }
      case "$skip": { const count = integer(argument); return rows => rows.slice(count); }
      case "$project": { const project = projector(argument); return rows => rows.map(project); }
      case "$group": return group(argument);
      case "$count":
        check(typeof argument === "string" && safeKey(argument) && !argument.includes("."), "Invalid count field");
        return rows => rows.length ? [{ [argument]: rows.length }] : [];
      default: check(false, "Unsupported aggregation stage: " + operator);
    }
  });
  return rows => stages.reduce((result, stage) => stage(result), rows).map(row => copy(row));
}
