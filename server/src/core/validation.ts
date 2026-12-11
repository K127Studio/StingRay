import { richTextPlain } from "./richtext.js";
import { HttpError, type FieldCondition, type FieldDef } from "./types.js";

const FORMATS: Record<string, { re: RegExp; label: string }> = {
  email: { re: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, label: "a valid email address" },
  url: { re: /^https?:\/\/[^\s/$.?#].[^\s]*$/i, label: "a valid http(s) URL" },
  slug: { re: /^[a-z0-9]+(?:-[a-z0-9]+)*$/, label: "a slug (lowercase letters, digits and dashes)" },
};

/** The rules of FieldDef.validation, on a value that already passed the type check. */
export function checkRules(f: FieldDef, value: unknown, path: string) {
  const v = f.validation;
  if (!v || value === null || value === undefined) return;
  const fail = (why: string) => {
    throw new HttpError(400, v.message ? `Field "${path}": ${v.message}` : `Field "${path}" ${why}`);
  };
  if (typeof value === "number") {
    if (v.min !== undefined && value < v.min) fail(`must be at least ${v.min}`);
    if (v.max !== undefined && value > v.max) fail(`must be at most ${v.max}`);
  }
  const text = f.type === "richtext" ? richTextPlain(value).trim() : typeof value === "string" ? value : null;
  if (text !== null) {
    const length = [...text].length;
    if (v.minLength !== undefined && length < v.minLength) fail(`must be at least ${v.minLength} characters`);
    if (v.maxLength !== undefined && length > v.maxLength) fail(`must be at most ${v.maxLength} characters`);
    if (f.type !== "richtext") {
      if (v.format && FORMATS[v.format] && !FORMATS[v.format].re.test(text)) fail(`must be ${FORMATS[v.format].label}`);
      if (v.pattern && !new RegExp(`^(?:${v.pattern})$`).test(text)) fail("does not match the required pattern");
    }
  }
}

const empty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);

/** Whether a conditional field applies to this record (values merged from the stored row and the write). */
export function conditionMet(c: FieldCondition | undefined, record: Record<string, unknown>) {
  if (!c) return true;
  const v = record[c.field];
  switch (c.op) {
    case "eq":
      return String(v ?? "") === String(c.value ?? "");
    case "neq":
      return String(v ?? "") !== String(c.value ?? "");
    case "in":
      return (Array.isArray(c.value) ? c.value : String(c.value ?? "").split(",").map((s) => s.trim())).map(String).includes(String(v ?? ""));
    case "truthy":
      return !empty(v) && v !== false && v !== 0;
    case "falsy":
      return empty(v) || v === false || v === 0;
    default:
      return true;
  }
}
