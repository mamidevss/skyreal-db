import { RE2JS } from "re2js";
import { check, SkyrealError } from "../utils/value.js";

export function pattern(value) {
  const source = value instanceof RegExp ? value.source : value;
  const flags = value instanceof RegExp ? value.flags : "";
  check(typeof source === "string" && source.length <= 256 && /^[imsu]*$/.test(flags), "Invalid regular expression");
  try {
    const expression = RE2JS.compile(source,
      (flags.includes("i") ? RE2JS.CASE_INSENSITIVE : 0) |
      (flags.includes("m") ? RE2JS.MULTILINE : 0) |
      (flags.includes("s") ? RE2JS.DOTALL : 0));
    check(expression.programSize() <= 4096, "Regular expression is too large");
    return input => typeof input === "string" && expression.test(input);
  } catch (cause) {
    throw new SkyrealError("INVALID_ARGUMENT", "Invalid or unsupported regular expression", { cause });
  }
}
