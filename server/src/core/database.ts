import { statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "../config.js";
import { database } from "../lib/db/index.js";
import type { PostgresSettings } from "../lib/db/open.js";
import type { SqliteDatabase } from "../lib/db/sqlite.js";
import { openSecret, sealSecret } from "./settingsecrets.js";
import { getSetting, setSetting } from "./system.js";
import { HttpError } from "./types.js";

/**
 * Connection settings for an external database. Saving them changes nothing by itself: moving to the
 * PostgreSQL they describe, and back, is in dbswitch.ts. MySQL can only be tested for now.
 */
export type DbDriver = "postgres" | "mysql" | "sqlite";
export type SslMode = "disable" | "require" | "verify-ca" | "verify-full";

export interface DatabaseSettings {
  driver: DbDriver;
  /** "fields" = host/port/user/…, "url" = single connection string. */
  mode: "fields" | "url";
  url: string;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** PostgreSQL search_path. */
  schema: string;
  ssl: { mode: SslMode; ca: string };
  pool: { min: number; max: number; idleTimeoutMs: number; connectionTimeoutMs: number };
  /** Per-statement timeout, 0 = none. */
  statementTimeoutMs: number;
  /** Path of the file, for driver "sqlite". */
  file: string;
  /** Optional read replicas (same driver and credentials). */
  replicas: { host: string; port: number }[];
}

export const DEFAULT_PORTS: Record<DbDriver, number> = { postgres: 5432, mysql: 3306, sqlite: 0 };

export const DEFAULT_DATABASE: DatabaseSettings = {
  driver: "postgres",
  mode: "fields",
  url: "",
  host: "localhost",
  port: 5432,
  database: "stingray",
  user: "",
  password: "",
  schema: "public",
  ssl: { mode: "disable", ca: "" },
  pool: { min: 0, max: 10, idleTimeoutMs: 30_000, connectionTimeoutMs: 5_000 },
  statementTimeoutMs: 0,
  file: "data/external.db",
  replicas: [],
};

const MASK = "••••••••";

/** Decrypted: the password, and the URL that may hold one. */
const load = (): DatabaseSettings => {
  const s = { ...DEFAULT_DATABASE, ...(getSetting<Partial<DatabaseSettings>>("database") ?? {}) };
  return { ...s, password: openSecret(s.password), url: openSecret(s.url) };
};

/** Hides the password and the password inside the URL. */
export function maskDatabase(s: DatabaseSettings = load()) {
  return {
    ...s,
    password: "",
    hasPassword: !!s.password,
    url: s.url.replace(/(\/\/[^:/@]+:)[^@]*@/, `$1${MASK}@`),
  };
}

/** Merges an edited config with the stored one: an omitted password or a masked URL keeps the saved secret. */
function merge(input: Partial<DatabaseSettings> & { clearPassword?: boolean }): DatabaseSettings {
  const current = load();
  const next: DatabaseSettings = {
    ...current,
    ...input,
    ssl: { ...current.ssl, ...(input.ssl ?? {}) },
    pool: { ...current.pool, ...(input.pool ?? {}) },
    replicas: input.replicas ?? current.replicas,
  };
  if (input.clearPassword) next.password = "";
  else if (!input.password) next.password = current.password;
  if (next.url.includes(MASK)) {
    const saved = current.url.match(/\/\/[^:/@]+:([^@]*)@/)?.[1] ?? "";
    next.url = next.url.replace(MASK, saved);
  }
  delete (next as any).clearPassword;
  delete (next as any).hasPassword;
  return next;
}

function validate(s: DatabaseSettings) {
  if (!["postgres", "mysql", "sqlite"].includes(s.driver)) throw new HttpError(400, `Unknown driver '${s.driver}'`);
  if (s.driver === "sqlite") {
    if (!s.file.trim()) throw new HttpError(400, "SQLite file path is required");
    return;
  }
  if (s.mode === "url") {
    if (!/^(postgres(ql)?|mysql):\/\//.test(s.url)) throw new HttpError(400, "Connection URL must start with postgres:// or mysql://");
  } else {
    if (!s.host.trim()) throw new HttpError(400, "Host is required");
    if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new HttpError(400, "Port must be between 1 and 65535");
    if (!s.database.trim()) throw new HttpError(400, "Database name is required");
  }
  if (s.pool.max < 1 || s.pool.min < 0 || s.pool.min > s.pool.max) throw new HttpError(400, "Pool: 0 ≤ min ≤ max, max ≥ 1");
}

export async function saveDatabase(input: Partial<DatabaseSettings> & { clearPassword?: boolean }) {
  const next = merge(input);
  validate(next);
  await setSetting("database", { ...next, password: sealSecret(next.password), url: sealSecret(next.url) });
  return maskDatabase(next);
}

/** Info about the database the engine is running on right now. */
export async function activeDatabase() {
  const about = { driver: database.kind, version: (await database.version()).replace(/^\w+ /, ""), tables: (await database.tables()).filter((t) => !t.view).length };
  if (database.kind === "postgres") {
    const row = (await database.getOne<{ place: string; size: number }>(
      `SELECT current_database() || ' · schema ' || current_schema() AS place, (SELECT COALESCE(SUM(pg_total_relation_size(c.oid)), 0) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'm')) AS size`,
    ))!;
    return { ...about, ...row };
  }
  // On D1 the file is the copy the server works on, as large as what is there.
  const { file, mirror } = database as unknown as SqliteDatabase;
  let size = 0;
  for (const f of [file, `${file}-wal`]) {
    try {
      size += statSync(f).size;
    } catch {
      /* no wal */
    }
  }
  return {
    ...about,
    place: mirror ? config.dbPath : file,
    size,
  };
}

const sslFor = (s: DatabaseSettings) =>
  s.ssl.mode === "disable" ? undefined : { rejectUnauthorized: s.ssl.mode !== "require", ...(s.ssl.ca ? { ca: s.ssl.ca } : {}) };

/** The saved settings, as the adapter takes them. */
export function postgresSettings(): PostgresSettings {
  const s = load();
  if (s.driver !== "postgres") throw new HttpError(400, "Save the connection of a PostgreSQL first");
  validate(s);
  return {
    ...(s.mode === "url" ? { connectionString: s.url } : { host: s.host, port: s.port, database: s.database, user: s.user, password: s.password }),
    schema: s.schema || "public",
    ssl: sslFor(s),
    min: s.pool.min,
    max: s.pool.max,
    idleTimeoutMillis: s.pool.idleTimeoutMs,
    connectionTimeoutMillis: s.pool.connectionTimeoutMs,
    ...(s.statementTimeoutMs > 0 && { statement_timeout: s.statementTimeoutMs }),
  };
}

/** Opens a real connection with the given (or saved) settings, runs a probe query and closes it. */
export async function testDatabase(input?: Partial<DatabaseSettings> & { clearPassword?: boolean }) {
  const s = input ? merge(input) : load();
  validate(s);
  const t = performance.now();
  const ms = () => Math.round(performance.now() - t);
  try {
    if (s.driver === "sqlite") {
      const db = new DatabaseSync(resolve(s.file), { readOnly: true });
      try {
        const v = db.prepare(`SELECT sqlite_version() AS v`).get() as { v: string };
        const n = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'`).get() as { n: number };
        return { ok: true, ms: ms(), server: `SQLite ${v.v}`, detail: `${n.n} tables` };
      } finally {
        db.close();
      }
    }
    if (s.driver === "postgres") {
      const { default: pg } = await import("pg");
      const client = new pg.Client(
        s.mode === "url"
          ? { connectionString: s.url, ssl: sslFor(s), connectionTimeoutMillis: s.pool.connectionTimeoutMs }
          : { host: s.host, port: s.port, database: s.database, user: s.user, password: s.password, ssl: sslFor(s), connectionTimeoutMillis: s.pool.connectionTimeoutMs },
      );
      await client.connect();
      try {
        const r = await client.query(`SELECT version() AS v, current_database() AS db, current_user AS u, (SELECT count(*) FROM information_schema.tables WHERE table_schema = $1)::int AS n`, [s.schema || "public"]);
        const row = r.rows[0];
        return { ok: true, ms: ms(), server: String(row.v).split(" on ")[0], detail: `db ${row.db} · user ${row.u} · ${row.n} tables in schema ${s.schema || "public"}` };
      } finally {
        await client.end();
      }
    }
    const mysql = await import("mysql2/promise");
    const conn = await mysql.createConnection(
      s.mode === "url"
        ? { uri: s.url, ssl: sslFor(s), connectTimeout: s.pool.connectionTimeoutMs }
        : { host: s.host, port: s.port, database: s.database, user: s.user, password: s.password, ssl: sslFor(s), connectTimeout: s.pool.connectionTimeoutMs },
    );
    try {
      const [rows] = await conn.query(`SELECT VERSION() AS v, DATABASE() AS db, CURRENT_USER() AS u, (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE()) AS n`);
      const row = (rows as any[])[0];
      return { ok: true, ms: ms(), server: `MySQL ${row.v}`, detail: `db ${row.db} · user ${row.u} · ${row.n} tables` };
    } finally {
      await conn.end();
    }
  } catch (e: any) {
    // Node network errors hide the real reason in .cause / .code (ECONNREFUSED, ENOTFOUND, ETIMEDOUT…).
    const code = e?.code ?? e?.cause?.code;
    const msg = e?.message || (e?.errors ?? []).map((x: any) => x.message).join("; ") || code || String(e);
    return { ok: false, ms: ms(), error: code && !msg.includes(code) ? `${code}: ${msg}` : msg };
  }
}
