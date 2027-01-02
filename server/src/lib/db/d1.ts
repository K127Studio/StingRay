import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { DatabaseSync, Session } from "node:sqlite";
import { HttpError } from "../../core/types.js";
import { readChanges, type Cell, type Change } from "./changes.js";
import { openSqlite, type Mirror, type SqliteDatabase } from "./sqlite.js";
import { q } from "./types.js";

/**
 * Cloudflare D1. It is SQLite, but far away and without transactions that read and then write: it only takes a list of
 * statements, all or nothing. So the server works on a SQLite copy beside it, and D1 is where the data is:
 *
 *   - at the start the copy is made again from D1;
 *   - a transaction runs on the copy, and the rows it changed go to D1 in one batch *before* it is committed here. What
 *     D1 refuses is undone here too: nobody is told "saved" for something that is not in D1;
 *   - one server at a time writes. Each start signs its name in D1, and each batch checks that it is still there: a
 *     server that was replaced is refused, and stops.
 *
 * In D1 the tables have their columns and primary key only. Keys between tables, triggers and indexes work here, on the
 * copy, and their effects arrive as rows; how to make them again is in `_stingray_schema`. Search indexes are derived
 * from the data and stay out. So D1 can be read by others, not written.
 */

/* ----------------------------------------------------------------- talking to D1 */

export interface D1Statement {
  sql: string;
  /** A Uint8Array travels as { base64 }. */
  params?: Cell[];
}
export interface D1Client {
  /** Everything or nothing. The rows of each statement. */
  batch(statements: D1Statement[]): Promise<Record<string, any>[][]>;
}
/** D1 answered no: nothing of the batch was done. Any other error leaves the doubt. */
export class D1Refused extends Error {}

/** `url`: the Worker that holds the binding, made with `d1Handler` of stingray-cms/cloudflare. */
export function d1Over(url: string, token?: string): D1Client {
  return {
    async batch(statements) {
      const body = JSON.stringify({ statements }, (_, value) => (value instanceof Uint8Array ? { base64: Buffer.from(value).toString("base64") } : value));
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body,
        signal: AbortSignal.timeout(40_000),
      });
      const answer = (await response.json().catch(() => null)) as { results?: Record<string, any>[][]; error?: string } | null;
      if (response.ok && answer?.results) return answer.results;
      const message = `D1: ${answer?.error ?? `HTTP ${response.status}`}`;
      throw response.status >= 400 && response.status < 500 ? new D1Refused(message) : new Error(message);
    },
  };
}

/* ----------------------------------------------------------------- limits of D1 */

/** One value, or one row: 2 MB. */
const LARGEST = 2_000_000;
/** Rows travel together as one JSON value, up to this. */
const PACK = 900_000;
/** A table larger than this is first written beside the old one, in several trips. */
const IN_ONE_TRIP = 2_000_000;
/** Rows asked at a time at the start. */
const PAGE = 500;
/** Questions to D1 at the same time at the start. */
const TOGETHER = 6;

const size = (value: string) => Buffer.byteLength(value);

/* ----------------------------------------------------------------- rows as statements */

interface Table {
  name: string;
  columns: { name: string; type: string; key: number }[];
}

/** Values JSON carries as they are: fractions and bytes go as parameters. */
const isPlain = (value: Cell | undefined) => value === null || (typeof value === "string" ? !value.includes("\0") : typeof value === "number" && Number.isSafeInteger(value));

/** Rows that go through the same statement: together in JSON when they can, one by one when they cannot. */
function pack(rows: Cell[][], together: string, alone: string): D1Statement[] {
  const out: D1Statement[] = [];
  let pile: string[] = [];
  let bytes = 0;
  const flush = () => {
    if (pile.length) out.push({ sql: together, params: [`[${pile.join(",")}]`] });
    pile = [];
    bytes = 0;
  };
  for (const row of rows) {
    const json = row.every(isPlain) ? JSON.stringify(row) : null;
    const length = json === null ? 0 : size(json) + 1;
    if (json === null || length > PACK) {
      const total = row.reduce<number>((sum, v) => sum + (typeof v === "string" ? size(v) : v instanceof Uint8Array ? v.length : 8), 0);
      if (total > LARGEST) throw new HttpError(413, "The record is too large: D1 keeps up to 2 MB in each");
      out.push({ sql: alone, params: row });
      continue;
    }
    if (bytes + length > PACK) flush();
    pile.push(json);
    bytes += length;
  }
  flush();
  return out;
}

function insertRows(table: string, columns: string[], rows: Cell[][]) {
  const into = `INSERT INTO ${q(table)} (${columns.map(q).join(", ")})`;
  return pack(rows, `${into} SELECT ${columns.map((_, i) => `value ->> ${i}`).join(", ")} FROM json_each(?)`, `${into} VALUES (${columns.map(() => "?").join(", ")})`);
}

/** The rows a transaction changed, as few statements as possible. A row appears once, so their order does not matter. */
function rowStatements(changes: Change[], tables: Map<string, Table>): D1Statement[] {
  const groups = new Map<string, { change: Change; names: string[]; set: number[]; rows: Cell[][] }>();
  for (const change of changes) {
    const { table, op, key, before, after } = change;
    const names = tables.get(table)!.columns.map((c) => c.name);
    const keys = key.flatMap((k, i) => (k ? [i] : []));
    const set = op === "update" ? after.flatMap((v, i) => (v === undefined ? [] : [i])) : [];
    const id = JSON.stringify([table, op, set]);
    let group = groups.get(id);
    if (!group) groups.set(id, (group = { change, names, set, rows: [] }));
    group.rows.push((op === "insert" ? after : [...keys.map((i) => before[i]), ...set.map((i) => after[i])]) as Cell[]);
  }
  return [...groups.values()].flatMap(({ change: { table, op, key }, names, set, rows }) => {
    if (op === "insert") return insertRows(table, names, rows);
    const keys = names.filter((_, i) => key[i]);
    const where = `WHERE ${keys.map((k) => `${q(k)} = ?`).join(" AND ")}`;
    if (op === "delete") {
      const which = keys.length === 1 ? q(keys[0]) : `(${keys.map(q).join(", ")})`;
      return pack(rows, `DELETE FROM ${q(table)} WHERE ${which} IN (SELECT ${keys.map((_, i) => `value ->> ${i}`).join(", ")} FROM json_each(?))`, `DELETE FROM ${q(table)} ${where}`);
    }
    return pack(
      rows,
      `UPDATE ${q(table)} SET ${set.map((c, i) => `${q(names[c])} = new.value ->> ${keys.length + i}`).join(", ")} FROM json_each(?) AS new WHERE ${keys.map((k, i) => `${q(table)}.${q(k)} = new.value ->> ${i}`).join(" AND ")}`,
      // The key comes first in the row: numbered, so that it may come last in the statement.
      `UPDATE ${q(table)} SET ${set.map((c, i) => `${q(names[c])} = ?${keys.length + i + 1}`).join(", ")} WHERE ${keys.map((k, i) => `${q(k)} = ?${i + 1}`).join(" AND ")}`,
    );
  });
}

/* ----------------------------------------------------------------- the structure */

interface Piece {
  type: string;
  name: string;
  tbl_name: string;
  sql: string;
}
/** Search indexes, and what SQLite keeps for itself. */
const isDerived = (name: string) => name.startsWith("_sr_fts_") || name.startsWith("sqlite_");
const OURS = "_stingray_";

function readStructure(raw: DatabaseSync): Map<string, Piece> {
  const pieces = raw.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL").all() as unknown as Piece[];
  return new Map(pieces.filter((p) => !isDerived(p.name) && !isDerived(p.tbl_name)).map((p) => [`${p.type} ${p.name}`, p]));
}

function readTable(raw: DatabaseSync, name: string): Table {
  const columns = raw.prepare(`SELECT name, type, pk AS "key" FROM pragma_table_xinfo(?) WHERE hidden = 0`).all(name) as unknown as Table["columns"];
  return { name, columns };
}

function plainTable(table: Table, name = table.name) {
  const keys = table.columns.filter((c) => c.key).sort((a, b) => a.key - b.key);
  const parts = [...table.columns.map((c) => `${q(c.name)} ${c.type}`), ...(keys.length ? [`PRIMARY KEY (${keys.map((c) => q(c.name)).join(", ")})`] : [])];
  return `CREATE TABLE ${q(name)} (${parts.join(", ")})`;
}

const isStructure = (sql: string) => !/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|REPLACE|PRAGMA|EXPLAIN|VALUES)\b/i.test(sql);
const nameIn = (quoted?: string, plain?: string) => quoted?.replaceAll('""', '"') ?? plain ?? "";

/* ----------------------------------------------------------------- the connector */

export interface D1Options {
  client: D1Client;
  /** Where the copy goes: thrown away and made again at each start. */
  file: string;
  cacheMb?: number;
  limitMs?: number;
  /** Another server took this one's place, or nobody knows whether D1 has the last write: the copy can no longer be trusted. */
  lost: (error: Error) => void;
}

export async function openD1({ client, file, lost, ...options }: D1Options): Promise<SqliteDatabase> {
  for (const end of ["", "-wal", "-shm"]) rmSync(file + end, { force: true });
  const me = randomUUID();
  const claim: D1Statement[] = [
    { sql: `CREATE TABLE IF NOT EXISTS ${OURS}writer (id INTEGER PRIMARY KEY, writer TEXT NOT NULL, seq INTEGER NOT NULL, batch TEXT NOT NULL)` },
    { sql: `CREATE TABLE IF NOT EXISTS ${OURS}schema (type TEXT NOT NULL, name TEXT NOT NULL, tbl_name TEXT NOT NULL, sql TEXT NOT NULL, PRIMARY KEY (type, name))` },
    { sql: `CREATE TABLE IF NOT EXISTS ${OURS}counters (name TEXT PRIMARY KEY, seq INTEGER NOT NULL)` },
    { sql: `INSERT INTO ${OURS}writer VALUES (1, ?, 0, '') ON CONFLICT (id) DO UPDATE SET writer = excluded.writer, seq = seq + 1`, params: [me] },
  ];
  // A container may start before its network does. Signing twice does no harm.
  for (let attempt = 0; ; attempt++)
    try {
      await client.batch(claim);
      break;
    } catch (error) {
      if (error instanceof D1Refused || attempt >= 5) throw error;
      await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
    }

  const mirror = (raw: DatabaseSync) => mirrorTo(client, raw, me, lost);
  const db = openSqlite(file, { ...options, mirror });
  try {
    await (db.mirror as D1Mirror).fill();
  } catch (error) {
    await db.close();
    throw error;
  }
  return { ...db, version: async () => `D1, copy in ${await db.version()}` };
}

interface D1Mirror extends Mirror {
  /** The copy, from what is in D1. */
  fill(): Promise<void>;
}

function mirrorTo(client: D1Client, raw: DatabaseSync, me: string, lost: (error: Error) => void): D1Mirror {
  // If the computer stops, the copy is made again anyway.
  raw.exec("PRAGMA synchronous = OFF");
  let seq = 0;
  let gone: Error | null = null;
  /** What D1 has. */
  let structure = new Map<string, Piece>();
  let counters = new Map<string, number>();

  function giveUp(reason: string): Error {
    if (!gone) {
      gone = new Error(reason);
      lost(gone);
    }
    return gone;
  }

  /** Sends a batch that counts only if this server is still the one that writes. */
  async function send(statements: D1Statement[]) {
    if (gone) throw gone;
    const batch = randomUUID();
    const guard: D1Statement = {
      // Not the writer any more: NULL, which the column refuses, and the whole batch with it.
      sql: `UPDATE ${OURS}writer SET seq = CASE WHEN writer = ?1 AND seq = ?2 THEN seq + 1 END, batch = ?3 WHERE id = 1`,
      params: [me, seq, batch],
    };
    for (let attempt = 0; ; attempt++) {
      let problem: Error;
      try {
        await client.batch([guard, ...statements]);
        seq++;
        return;
      } catch (error) {
        problem = error as Error;
      }
      // Done or not? D1 knows: the answer may have been lost on the way, and a try that seemed failed may arrive later.
      let state: Record<string, any> | undefined;
      try {
        [[state]] = await client.batch([{ sql: `SELECT writer, seq, batch FROM ${OURS}writer WHERE id = 1` }]);
      } catch {
        // Asked again after the next try.
      }
      if (state) {
        if (state.writer !== me) throw giveUp("another Stingray now writes to this D1");
        if (state.batch === batch) {
          seq++;
          return;
        }
        if (state.seq !== seq) throw giveUp("D1 was written by someone else");
        if (problem instanceof D1Refused) throw problem;
      }
      if (attempt >= 4) throw giveUp(`D1 does not answer (${problem.message})`);
      await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
    }
  }

  function readCounters() {
    if (!raw.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get()) return new Map<string, number>();
    const rows = raw.prepare("SELECT name, seq FROM sqlite_sequence").all() as { name: string; seq: number }[];
    return new Map(rows.filter((r) => !isDerived(r.name)).map((r) => [r.name, Number(r.seq)]));
  }

  /** A whole table, in place of the one in D1. What is long to send goes beside it before. */
  async function replaceTable(table: Table): Promise<D1Statement[]> {
    const names = table.columns.map((c) => c.name);
    const beside = `${OURS}new_${randomUUID().slice(0, 8)}`;
    let ready: D1Statement[] = [];
    let bytes = 0;
    let moved = false;
    const send = async () => {
      if (!moved) ready.unshift({ sql: plainTable(table, beside) });
      moved = true;
      await client.batch(ready);
      ready = [];
      bytes = 0;
    };
    let rows: Cell[][] = [];
    const add = async () => {
      // Always written for the table beside; the names are put right when everything goes in one trip.
      const statements = insertRows(beside, names, rows);
      rows = [];
      ready.push(...statements);
      bytes += statements.reduce((sum, s) => sum + s.params!.reduce<number>((n, p) => n + (typeof p === "string" ? p.length : 8), 0), 0);
      if (bytes > IN_ONE_TRIP) await send();
    };
    const all = raw.prepare(`SELECT ${names.map(q).join(", ")} FROM ${q(table.name)}`);
    all.setReadBigInts(true);
    for (const row of all.iterate() as Iterable<Record<string, any>>) {
      rows.push(
        names.map((n) => {
          if (typeof row[n] !== "bigint") return row[n];
          const value = Number(row[n]);
          if (!Number.isSafeInteger(value)) throw new HttpError(400, `D1 cannot keep the whole number ${row[n]}: store it as text`);
          return value;
        }),
      );
      if (rows.length >= 1000) await add();
    }
    if (rows.length) await add();
    if (moved && ready.length) await send();
    return [
      { sql: `DROP TABLE IF EXISTS ${q(table.name)}` },
      ...(moved ? [] : [{ sql: plainTable(table, beside) }, ...ready]),
      { sql: `ALTER TABLE ${q(beside)} RENAME TO ${q(table.name)}` },
    ];
  }

  /** `dirty`: tables to send whole. `everything`: all of them. */
  async function commit(changes: Change[], dirty: Set<string>, structureTouched: boolean, everything: boolean) {
    const statements: D1Statement[] = [];
    let next = structure;
    const whole = new Set<string>();
    if (structureTouched || everything) {
      next = readStructure(raw);
      for (const [id, p] of structure)
        if (!next.has(id)) {
          statements.push({ sql: `DELETE FROM ${OURS}schema WHERE type = ? AND name = ?`, params: [p.type, p.name] });
          if (p.type === "table") statements.push({ sql: `DROP TABLE IF EXISTS ${q(p.name)}` }, { sql: `DELETE FROM ${OURS}counters WHERE name = ?`, params: [p.name] });
        }
      for (const [id, p] of next) {
        const known = structure.get(id);
        if (p.type === "table" && (everything || !known || known.sql !== p.sql)) whole.add(p.name);
        if (known?.sql !== p.sql || known.tbl_name !== p.tbl_name)
          statements.push({
            sql: `INSERT INTO ${OURS}schema VALUES (?, ?, ?, ?) ON CONFLICT (type, name) DO UPDATE SET tbl_name = excluded.tbl_name, sql = excluded.sql`,
            params: [p.type, p.name, p.tbl_name, p.sql],
          });
      }
    }
    for (const name of dirty) if (next.has(`table ${name}`)) whole.add(name);

    // Dropped since, or renamed: under its new name it goes whole.
    changes = changes.filter((c) => next.has(`table ${c.table}`));
    const tables = new Map<string, Table>();
    for (const name of new Set(changes.map((c) => c.table))) tables.set(name, readTable(raw, name));
    const rows = changes.filter((c) => {
      if (whole.has(c.table)) return false;
      if (tables.get(c.table)!.columns.length === c.key.length) return true;
      // A computed column, which a session may count: the table goes whole.
      whole.add(c.table);
      return false;
    });
    for (const name of whole) statements.push(...(await replaceTable(readTable(raw, name))));
    statements.push(...rowStatements(rows.filter((c) => !whole.has(c.table)), tables));
    // A number given to a record is not given again, not even after a restart.
    const numbers = readCounters();
    for (const [name, last] of numbers)
      if (counters.get(name) !== last) statements.push({ sql: `INSERT INTO ${OURS}counters VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET seq = excluded.seq`, params: [name, last] });
    if (!statements.length) return;
    await send(statements);
    structure = next;
    counters = numbers;
  }

  return {
    begin() {
      if (gone) throw gone;
      let session: Session | null = raw.createSession();
      const parts: Change[] = [];
      const dirty = new Set<string>();
      let structureTouched = false;
      let everything = false;
      /** How many times the recording was taken and started again. */
      let cuts = 0;
      const take = () => {
        const data = session!.changeset();
        session!.close();
        session = null;
        // Read before the structure changes: afterwards it could not be.
        for (const change of readChanges(data, isDerived)) parts.push(change);
      };
      return {
        statement(sql, work) {
          if (!isStructure(sql)) return work();
          // A session does not survive a change to its tables: what there is so far is put aside.
          take();
          cuts++;
          structureTouched = true;
          for (const [, quoted, plain] of sql.matchAll(/\b(?:DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE)\s+(?:"((?:[^"]|"")+)"|(\w+))/gi)) {
            const name = nameIn(quoted, plain);
            if (isDerived(name)) continue;
            dirty.add(name);
            // Dropping a table deletes its rows first, and the keys of others answer to that.
            let found = true;
            const reached = new Set([name]);
            while (found) {
              found = false;
              for (const p of structure.values())
                if (p.type === "table" && !reached.has(p.name) && raw.prepare(`SELECT "table" AS parent FROM pragma_foreign_key_list(?)`).all(p.name).some((k) => reached.has(String(k.parent)))) {
                  reached.add(p.name);
                  found = true;
                }
            }
            for (const r of reached) dirty.add(r);
          }
          // Rows written in the same text as the structure are not recorded.
          if (!/^\s*CREATE\s+TRIGGER\b/i.test(sql) && /(^|;)\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) everything = true;
          try {
            return work();
          } finally {
            session = raw.createSession();
          }
        },
        mark: () => cuts,
        undone(mark) {
          // Part of what was put aside no longer holds.
          if (mark !== cuts) everything = true;
        },
        async commit(wrote) {
          take();
          // A session does not see tables without a primary key.
          const touched = new Set([...wrote, ...parts.map((c) => c.table.toLowerCase())]);
          const live = raw.prepare(`SELECT name FROM sqlite_master m WHERE type = 'table' AND NOT EXISTS (SELECT 1 FROM pragma_table_info(m.name) WHERE pk > 0)`).all() as { name: string }[];
          for (const { name } of live) {
            if (isDerived(name)) continue;
            const parents = raw.prepare(`SELECT "table" AS parent FROM pragma_foreign_key_list(?)`).all(name);
            if (touched.has("") || touched.has(name.toLowerCase()) || parents.some((k) => touched.has(String(k.parent).toLowerCase()))) dirty.add(name);
          }
          // Cut in several parts, a row may be in more than one of them, in order.
          if (cuts && !everything) for (const name of repeated(parts)) dirty.add(name);
          await commit(parts, dirty, structureTouched, everything);
        },
        end() {
          session?.close();
          session = null;
        },
      };
    },
    async replaceAll() {
      try {
        await commit([], new Set(), true, true);
      } catch (error) {
        // Already committed here, and not there.
        throw giveUp(`D1 did not take the restored data (${(error as Error).message})`);
      }
    },
    async fill() {
      const [state, pieces, numbers, leftovers] = await client.batch([
        { sql: `SELECT writer, seq FROM ${OURS}writer WHERE id = 1` },
        { sql: `SELECT type, name, tbl_name, sql FROM ${OURS}schema` },
        { sql: `SELECT name, seq FROM ${OURS}counters` },
        { sql: `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_stingray\\_new\\_%' ESCAPE '\\'` },
      ]);
      if (state[0]?.writer !== me) throw new Error("another Stingray started on this D1 at the same moment");
      seq = state[0].seq;
      // Tables that were being sent when a server stopped.
      if (leftovers.length) await client.batch(leftovers.map((t) => ({ sql: `DROP TABLE IF EXISTS ${q(t.name)}` })));
      structure = new Map((pieces as Piece[]).map((p) => [`${p.type} ${p.name}`, p]));
      const list = [...structure.values()];
      raw.exec("PRAGMA foreign_keys = OFF; BEGIN");
      try {
        const tables = list.filter((p) => p.type === "table");
        for (const t of tables) raw.exec(t.sql);
        await Promise.all(Array.from({ length: TOGETHER }, async () => {
          for (let t = tables.pop(); t; t = tables.pop()) await fillTable(readTable(raw, t.name));
        }));
        for (const type of ["index", "view", "trigger"]) for (const p of list) if (p.type === type) raw.exec(p.sql);
        counters = new Map(numbers.map((n) => [n.name, n.seq]));
        for (const [name, last] of counters) {
          raw.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(name);
          raw.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(name, last);
        }
        raw.exec("COMMIT");
      } catch (error) {
        if (raw.isTransaction) raw.exec("ROLLBACK");
        throw error;
      } finally {
        raw.exec("PRAGMA foreign_keys = ON");
      }
    },
  };

  async function fillTable(table: Table) {
    const names = table.columns.map((c) => q(c.name));
    const insert = raw.prepare(`INSERT INTO ${q(table.name)} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`);
    let last: number | null = null;
    let page = PAGE;
    for (;;) {
      let rows: Record<string, any>[];
      try {
        [rows] = await client.batch([
          {
            sql: `SELECT _rowid_ AS r, ${names.map((n, i) => `${n} AS c${i}`).join(", ")} FROM ${q(table.name)}${last === null ? "" : " WHERE _rowid_ > ?"} ORDER BY _rowid_ LIMIT ${page}`,
            params: last === null ? [] : [last],
          },
        ]);
      } catch (error) {
        // Large rows: fewer at a time.
        if (page === 1) throw error;
        page = Math.max(1, page >> 2);
        continue;
      }
      // D1 gives bytes as a list of numbers.
      for (const row of rows) insert.run(...names.map((_, i) => (Array.isArray(row[`c${i}`]) ? Uint8Array.from(row[`c${i}`]) : row[`c${i}`])));
      if (rows.length < page) return;
      last = rows[rows.length - 1].r;
    }
  }
}

/** The tables where the same row was changed in more than one part. */
function repeated(changes: Change[]) {
  const seen = new Set<string>();
  const out = new Set<string>();
  for (const { table, op, key, before, after } of changes) {
    const row = op === "insert" ? after : before;
    const id = JSON.stringify([table, key.flatMap((k, i) => (k ? [row[i]] : []))]);
    if (seen.has(id)) out.add(table);
    seen.add(id);
  }
  return out;
}
