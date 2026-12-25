import { HttpError } from "./types.js";

/**
 * "Only if…" for automations, webhooks and connected apps: one filter on the record of the event, with
 * the operators of the queries, checked in memory. Two more keys look at how the record was before:
 *   _changed  one of these fields changes: { "_changed": ["status"] }
 *   _became   the record starts to match now: { "_became": { "status": "ready" } }
 */

type Data = Record<string, any>;
export type Conditions = Record<string, any>;

const OPERATORS: Record<string, (v: any, x: any) => boolean> = {
  _eq: (v, x) => (x === null ? v === null || v === undefined : v == x),
  _neq: (v, x) => (x === null ? v !== null && v !== undefined : v != x),
  _gt: (v, x) => v > x,
  _gte: (v, x) => v >= x,
  _lt: (v, x) => v < x,
  _lte: (v, x) => v <= x,
  _in: (v, x) => Array.isArray(x) && x.some((y) => y == v),
  _nin: (v, x) => Array.isArray(x) && !x.some((y) => y == v),
  _contains: (v, x) => (Array.isArray(v) ? v.includes(x) : String(v ?? "").toLowerCase().includes(String(x).toLowerCase())),
  _startsWith: (v, x) => String(v ?? "").startsWith(String(x)),
  _endsWith: (v, x) => String(v ?? "").endsWith(String(x)),
  _null: (v, x) => (x ? v === null || v === undefined : v !== null && v !== undefined),
};

const isObject = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v);
/** { price: 3 } is short for { price: { _eq: 3 } }. */
const operatorsOf = (value: unknown): Data => (isObject(value) && Object.keys(value).every((k) => k.startsWith("_")) ? value : { _eq: value });

export function matchRecord(where: unknown, record: Data | null, previous?: Data | null): boolean {
  if (!isObject(where)) return true;
  const row = record ?? previous ?? {};
  return Object.entries(where).every(([key, value]) => {
    if (key === "_and") return (value as unknown[]).every((w) => matchRecord(w, record, previous));
    if (key === "_or") return (value as unknown[]).some((w) => matchRecord(w, record, previous));
    if (key === "_not") return !matchRecord(value, record, previous);
    if (key === "_became") return !!record && matchRecord(value, record) && !(previous && matchRecord(value, previous));
    if (key === "_changed") return !!previous && !!record && [value].flat().some((f) => differs(record, previous, String(f)));
    return Object.entries(operatorsOf(value)).every(([op, x]) => {
      if (!Object.hasOwn(OPERATORS, op)) throw new HttpError(400, `Unknown operator in conditions: ${op}`);
      return OPERATORS[op](row[key], x);
    });
  });
}

/** Checked when they are saved, so a typing mistake shows there and not as something that never runs. null: no conditions. */
export function cleanConditions(input: unknown): Conditions | null {
  if (input === undefined || input === null) return null;
  const check = (where: unknown) => {
    if (!isObject(where)) throw new HttpError(400, 'Conditions must be an object like { "status": "ready" }');
    for (const [key, value] of Object.entries(where)) {
      if (key === "_and" || key === "_or") {
        if (!Array.isArray(value)) throw new HttpError(400, `Conditions: ${key} needs a list`);
        value.forEach(check);
      } else if (key === "_not" || key === "_became") check(value);
      else if (key === "_changed") {
        if (![value].flat().every((f) => typeof f === "string")) throw new HttpError(400, "Conditions: _changed needs names of fields");
      } else if (key.startsWith("_") && !["_status", "_published_at", "_publish_at"].includes(key)) throw new HttpError(400, `Unknown condition: ${key}`);
      else for (const op of Object.keys(operatorsOf(value))) if (!Object.hasOwn(OPERATORS, op)) throw new HttpError(400, `Unknown operator in conditions: ${op}`);
    }
  };
  check(input);
  return Object.keys(input as Data).length ? (input as Conditions) : null;
}

const differs = (a: Data, b: Data | null | undefined, field: string) => JSON.stringify(a[field] ?? null) !== JSON.stringify(b?.[field] ?? null);
const COLUMNS = new Set(["updated_at", "_draft"]);
/** Names of the fields of `next` that are not as they were. */
export const changedFields = (next: Data | null, previous: Data | null | undefined) => Object.keys(next ?? {}).filter((k) => !COLUMNS.has(k) && differs(next!, previous, k));
