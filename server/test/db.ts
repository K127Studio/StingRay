import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { openPostgres } from "../src/lib/db/postgres.js";
import { openSqlite } from "../src/lib/db/sqlite.js";
import type { Database } from "../src/lib/db/types.js";

/**
 * The database of the servers under test: a SQLite file each or, with STINGRAY_TEST_POSTGRES=postgres://…, a schema each
 * of that PostgreSQL, or with STINGRAY_TEST_D1=http://… (scripts/d1-local.mjs) a D1 each. The same tests run on all.
 */
const server = process.env.STINGRAY_TEST_POSTGRES;
export const onPostgres = !!server;
const d1 = process.env.STINGRAY_TEST_D1;
export const onD1 = !!d1;
const folders = new Map<string, string>();

/** The address of a new empty one, for STINGRAY_DB. */
export function newDatabase(dir: string) {
  if (d1) {
    const address = `d1+${d1}/${randomBytes(8).toString("hex")}`;
    folders.set(address, dir);
    return address;
  }
  if (!server) return join(dir, "db.sqlite");
  const url = new URL(server);
  url.searchParams.set("schema", `test_${randomBytes(6).toString("hex")}`);
  return url.href;
}

/** To look inside, or write from outside, while the server runs. */
export async function openDatabase(address: string): Promise<Database> {
  // The copy the server works on: what is written here from outside does not reach D1, but the server sees it.
  if (/^d1\+/.test(address)) return openSqlite(join(folders.get(address)!, "d1-copy.db"));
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
