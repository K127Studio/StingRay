import { AsyncLocalStorage } from "node:async_hooks";
import { openConfigured } from "./open.js";
import type { Database } from "./types.js";

/**
 * The database of this server. Everything else imports these functions and never a driver: which database answers is
 * decided here, from the settings.
 *
 *   const rows = await getAll(`SELECT * FROM "posts" WHERE "views" > ?`, [100]);
 */
let active: Database = await openConfigured().catch((error) => {
  console.error(`[stingray] cannot open the database: ${error.message}`);
  process.exit(1);
});

/** Set while data is copied to another database: what runs there talks to that one. */
const elsewhere = new AsyncLocalStorage<{ database: Database; open: boolean }>();
const current = () => {
  const other = elsewhere.getStore();
  // Timers started in there live on: afterwards they work with the active one.
  return other?.open ? other.database : active;
};

export const database = new Proxy({} as Database, { get: (_, name) => current()[name as keyof Database] });
/** The database itself, for what only one of them can do. */
export const currentDatabase = current;
/** Everything `fn` asks goes to `other`. */
export async function using<T>(other: Database, fn: () => Promise<T>): Promise<T> {
  const store = { database: other, open: true };
  try {
    return await elsewhere.run(store, fn);
  } finally {
    store.open = false;
  }
}
/** From now on this is the database of the server. Gives back the one before, still open. */
export function switchTo(next: Database): Database {
  const before = active;
  active = next;
  return before;
}

export const getAll = <T = Record<string, any>>(sql: string, params?: unknown[]) => current().getAll<T>(sql, params);
export const getOne = <T = Record<string, any>>(sql: string, params?: unknown[]) => current().getOne<T>(sql, params);
export const run = (sql: string, params?: unknown[]) => current().run(sql, params);
export const insert = (sql: string, params?: unknown[], key?: string) => current().insert(sql, params, key);
export const exec = (sql: string) => current().exec(sql);
export const transaction = <T>(fn: () => T | Promise<T>, options?: { rebuild?: boolean }) => current().transaction(fn, options);

export { now, q } from "./types.js";
export type { Database } from "./types.js";
