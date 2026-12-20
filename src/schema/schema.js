import { check, copy, equal, own, plain, safeKey, SkyrealError } from "../utils/value.js";
import { pattern } from "../validation/pattern.js";

export const Mixed = Symbol("Mixed");
const types = [String, Number, Boolean, Array, Object, Date, Mixed];
const optionNames = new Set(["type", "required", "default", "enum", "min", "max", "minLength", "maxLength", "match", "validate"]);

function compile(rule) {
  if (types.includes(rule) || rule instanceof Schema || Array.isArray(rule)) rule = { type: rule };
  else if (plain(rule)) {
    const declaresType = own(rule, "type") && (types.includes(rule.type) ||
      rule.type instanceof Schema || Array.isArray(rule.type) || plain(rule.type));
    const hasOptions = !own(rule, "type") && Object.keys(rule).length > 0 &&
      Object.keys(rule).every(key => optionNames.has(key)) &&
      Object.values(rule).some(value => !types.includes(value) && !(value instanceof Schema));
    if (!declaresType && !hasOptions) rule = { type: new Schema(rule) };
  }
  check(plain(rule) && Object.keys(rule).every(key => optionNames.has(key)), "Invalid schema rule");
  let { type = Mixed } = rule;
  if (plain(type)) type = new Schema(type);
  if (Array.isArray(type)) check(type.length === 1, "Use one element type per array descriptor");
  const element = Array.isArray(type) ? compile(type[0]) : null;
  check(types.includes(type) || type instanceof Schema || element, "Unsupported schema type");
  if (own(rule, "required")) check(typeof rule.required === "boolean", "Invalid required rule");
  if (own(rule, "enum")) check(Array.isArray(rule.enum) && rule.enum.length > 0, "Invalid enum rule");
  for (const key of ["min", "max"]) if (own(rule, key)) {
    check((typeof rule[key] === "number" && Number.isFinite(rule[key])) ||
      (rule[key] instanceof Date && Number.isFinite(rule[key].getTime())), "Invalid bound");
  }
  for (const key of ["minLength", "maxLength"]) if (own(rule, key)) {
    check(Number.isSafeInteger(rule[key]) && rule[key] >= 0, "Invalid length bound");
  }
  const matches = own(rule, "match") ? pattern(rule.match) : null;
  const validator = typeof rule.validate === "function" ? rule.validate : rule.validate?.validator;
  if (own(rule, "validate")) check(typeof validator === "function", "Invalid custom validator");
  const choices = rule.enum && copy(rule.enum);
  const hasDefault = own(rule, "default");
  const defaultValue = hasDefault && typeof rule.default !== "function" ? copy(rule.default) : rule.default;

  return (value, field, defaults) => {
    const fail = message => { throw new SkyrealError("VALIDATION", field + ": " + message); };
    if (value === undefined && defaults && hasDefault) {
      value = copy(typeof defaultValue === "function" ? defaultValue() : defaultValue);
    }
    if (value === undefined) {
      if (rule.required) fail("required");
      return value;
    }
    if (element || type === Array) {
      if (!Array.isArray(value)) fail("expected Array");
      if (element) value = value.map((entry, index) => element(entry, field + "." + index, defaults));
    } else if (type instanceof Schema) {
      value = type.parse(value, { defaults, prefix: field + "." });
    } else if (type !== Mixed) {
      const valid = type === Object ? plain(value) :
        type === Date ? value instanceof Date :
        type === Number ? typeof value === "number" && Number.isFinite(value) :
        typeof value === type.name.toLowerCase();
      if (!valid) fail("expected " + type.name);
    }
    if (rule.required && (value === null || value === "")) fail("required");
    if (choices && !choices.some(choice => equal(choice, value))) fail("value outside enum");
    if (own(rule, "min") && !((typeof value === "number" || value instanceof Date) && value >= rule.min)) fail("below min");
    if (own(rule, "max") && !((typeof value === "number" || value instanceof Date) && value <= rule.max)) fail("above max");
    const length = typeof value === "string" || Array.isArray(value) ? value.length : undefined;
    if (own(rule, "minLength") && !(length >= rule.minLength)) fail("below minLength");
    if (own(rule, "maxLength") && !(length <= rule.maxLength)) fail("above maxLength");
    if (matches && !matches(value)) fail("does not match");
    if (validator && validator(copy(value)) !== true) fail(rule.validate.message || "custom validation failed");
    return value;
  };
}

export class Schema {
  static get Mixed() { return Mixed; }
  #fields;
  constructor(fields = {}) {
    check(plain(fields), "Expected schema definition");
    this.#fields = Object.entries(fields).map(([field, rule]) => {
      check(safeKey(field) && !field.includes("."), "Invalid schema field");
      return [field, compile(rule)];
    });
  }

  parse(document, { defaults = true, prefix = "" } = {}) {
    check(plain(document), prefix + "Expected a document object", "VALIDATION");
    const result = copy(document);
    for (const [field, validate] of this.#fields) {
      const value = validate(own(result, field) ? result[field] : undefined, prefix + field, defaults);
      if (value !== undefined) result[field] = value;
    }
    return result;
  }
}
