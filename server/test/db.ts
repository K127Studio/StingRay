import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { openPostgres } from "../src/lib/db/postgres.js";
import { openSqlite } from "../src/lib/db/sqlite.js";
import type { Database } from "../src/lib/db/types.js";

/**
 * The database of the servers under test: a SQLite file each or, with STINGRAY_TEST_POSTGRES=postgres://…, a schema each
 * of that PostgreSQL. The same tests run on both.
 */
const server = process.env.STINGRAY_TEST_POSTGRES;
export const onPostgres = !!server;

/** The address of a new empty one, for STINGRAY_DB. */
export function newDatabase(dir: string) {
  if (!server) return join(dir, "db.sqlite");
  const url = new URL(server);
  url.searchParams.set("schema", `test_${randomBytes(6).toString("hex")}`);
  return url.href;
}

/** To look inside, or write from outside, while the server runs. */
export async function openDatabase(address: string): Promise<Database> {
  if (!/^postgres/.test(address)) return openSqlite(address);
  const url = new URL(address);
  const schema = url.searchParams.get("schema")!;
  url.searchParams.delete("schema");
  return openPostgres({ connectionString: url.href, schema, max: 2 });
}

/** A file goes away with its folder. */
export async function dropDatabase(address: string) {
  if (!/^postgres/.test(address)) return;
  const db = await openDatabase(address);
  try {
    await db.exec(`DROP SCHEMA IF EXISTS "${new URL(address).searchParams.get("schema")}" CASCADE`);
  } finally {
    await db.close();
  }
}
