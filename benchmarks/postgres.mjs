/**
 * The same comparison on PostgreSQL: BENCH_POSTGRES=postgres://postgres@127.0.0.1:5432, a superuser of a server on this
 * computer. Every system gets a database of its own, "bench_<id>", emptied at each seed.
 */
import { createHash } from "node:crypto";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

export const server = process.env.BENCH_POSTGRES;
export const nameOf = (s) => `bench_${s.id}`;
export const addressOf = (s) => server && Object.assign(new URL(server), { pathname: `/${nameOf(s)}` }).href;

async function on(address, job) {
  const client = new pg.Client({ connectionString: address });
  await client.connect();
  try {
    return await job(client);
  } finally {
    await client.end();
  }
}
export const version = () => on(server, async (c) => `PostgreSQL ${(await c.query("SHOW server_version")).rows[0].server_version}`);
export const empty = (s) =>
  on(server, async (c) => {
    for (const name of [nameOf(s), `${nameOf(s)}_fresh`]) await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${nameOf(s)} TEMPLATE template0 ENCODING 'UTF8'`);
  });
export const keepFresh = (s) =>
  on(server, async (c) => {
    await c.query(`DROP DATABASE IF EXISTS ${nameOf(s)}_fresh WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${nameOf(s)}_fresh TEMPLATE ${nameOf(s)}`);
  });
export const restore = (s) =>
  on(server, async (c) => {
    if (!(await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [`${nameOf(s)}_fresh`])).rowCount) return;
    await c.query(`DROP DATABASE IF EXISTS ${nameOf(s)} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${nameOf(s)} TEMPLATE ${nameOf(s)}_fresh`);
    // The copy is still being written to disk: not while a system is measured.
    await c.query("CHECKPOINT");
  });
export const megabytes = (s) => on(server, async (c) => Math.round((await c.query("SELECT pg_database_size($1) AS n", [nameOf(s)])).rows[0].n / 1e6));

const quote = (v) => (v === null || v === undefined ? "" : `"${String(v).replaceAll('"', '""')}"`);

/** The `seed` of a system, written for SQLite: each INSERT becomes a file that the server reads with COPY. */
export const fill = (s, dir, data, index) =>
  on(addressOf(s), async (c) => {
    await c.query("SET session_replication_role = replica"); // rows in any order
    const types = new Map((await c.query("SELECT table_name || '.' || column_name AS name, data_type FROM information_schema.columns WHERE table_schema = 'public'")).rows.map((r) => [r.name, r.data_type]));
    const files = new Map();
    s.seed({
      prepare(sql) {
        const [, table, names, values] = /^INSERT INTO (\w+) \((.*?)\) VALUES \((.*)\)$/s.exec(sql);
        const columns = names.split(",").map((n) => n.trim().replaceAll('"', ""));
        const fixed = values.split(",").map((v) => v.trim());
        const isDate = columns.map((n) => /^timestamp|^date/.test(types.get(`${table}.${n}`) ?? ""));
        const file = join(dir, `seed-${createHash("sha256").update(sql).digest("hex").slice(0, 8)}.csv`);
        const f = { table, columns, file, lines: [], flush: () => (appendFileSync(file, f.lines.join("")), (f.lines = [])) };
        writeFileSync(file, "");
        files.set(file, f);
        return {
          run(...given) {
            let i = 0;
            const row = fixed.map((v, k) => {
              const value = v === "?" ? given[i++] : v.replace(/^'|'$/g, "");
              return quote(isDate[k] && typeof value === "number" ? new Date(value).toISOString() : value);
            });
            if (f.lines.push(row.join(",") + "\n") >= 5000) f.flush();
          },
        };
      },
    }, data);
    const indexes = (await c.query("SELECT indexname, indexdef FROM pg_indexes i WHERE schemaname = 'public' AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conname = i.indexname)")).rows;
    for (const i of indexes) await c.query(`DROP INDEX "${i.indexname}"`);
    for (const f of files.values()) {
      f.flush();
      await c.query(`COPY "${f.table}" (${f.columns.map((n) => `"${n}"`).join(", ")}) FROM '${f.file.replaceAll("\\", "/")}' (FORMAT csv)`);
      rmSync(f.file);
    }
    for (const i of indexes) await c.query(i.indexdef);
    // New records go on after the ones just written.
    for (const { table } of files.values())
      if ((types.get(`${table}.id`) ?? "").includes("int")) await c.query(`SELECT setval(pg_get_serial_sequence('"${table}"', 'id'), (SELECT MAX(id) FROM "${table}"))`);
    await index(c);
    await c.query("VACUUM ANALYZE");
  });
