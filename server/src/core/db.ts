import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { config } from "../config.js";

const file = resolve(config.dbPath);
mkdirSync(dirname(file), { recursive: true });

export const db = new DatabaseSync(file);
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
// Negative: kilobytes instead of pages.
db.exec(`PRAGMA cache_size = -${config.dbCacheMb * 1024}`);

export type Param = SQLInputValue;

/** SQLite has no booleans or objects: coerce what JS gives us. */
export function toParam(value: unknown): Param {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "string") return value;
  if (value instanceof Uint8Array) return value;
  return String(value);
}

export const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

export function all<T = Record<string, any>>(sql: string, params: unknown[] = []): T[] {
  return db.prepare(sql).all(...params.map(toParam)) as T[];
}
export function get<T = Record<string, any>>(sql: string, params: unknown[] = []): T | undefined {
  return db.prepare(sql).get(...params.map(toParam)) as T | undefined;
}
export function run(sql: string, params: unknown[] = []) {
  return db.prepare(sql).run(...params.map(toParam));
}

let depth = 0;
/** Nested-safe transaction: the outermost level uses BEGIN, inner ones use SAVEPOINTs. */
export function tx<T>(fn: () => T): T {
  const sp = `sp_${depth}`;
  db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
  depth++;
  try {
    const result = fn();
    depth--;
    db.exec(depth === 0 ? "COMMIT" : `RELEASE ${sp}`);
    return result;
  } catch (error) {
    depth--;
    db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
    throw error;
  }
}

export const now = () => new Date().toISOString();
