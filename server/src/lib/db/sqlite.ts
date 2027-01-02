import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Question } from "./reader.js";
import type { Groups } from "./reader.js";
import { NoReaders, openReaders } from "./readers.js";
import { inTurn, q, toParam, type Column, type Database, type Structure, type TextIndex, type Violation } from "./types.js";

/** SQLite, in a file of this server: the database Stingray uses when no other is set. */
export interface SqliteDatabase extends Database {
  readonly kind: "sqlite";
  readonly file: string;
  /** For what only a file can do: VACUUM INTO, PRAGMA. Not inside a transaction of another request. */
  readonly raw: DatabaseSync;
  /** A consistent copy in a new file, while the server keeps writing. */
  backupTo(file: string): Promise<void>;
  /** Another file in place of what there is, except the tables in `keep`. All of it or nothing. */
  restoreFrom(file: string, keep: Set<string>): Promise<void>;
  readonly mirror?: Mirror;
}

/** Another place that gets every change before it is committed here: see d1.ts. What it refuses is undone. */
export interface Mirror {
  begin(): Recording;
  /** After everything was replaced. */
  replaceAll(): Promise<void>;
}
export interface Recording {
  /** Runs a statement. */
  statement<T>(sql: string, work: () => T): T;
  /** At the start of a part that can fail alone, and when it did. */
  mark(): number;
  undone(mark: number): void;
  /** `wrote`: the tables named by the statements, in lower case; "" for any. */
  commit(wrote: Set<string>): Promise<void>;
  end(): void;
}

interface Transaction {
  depth: number;
  /** The tables it has written. */
  wrote: Set<string>;
  recording?: Recording;
}

/** With more records than this, going through the table finds a page sooner than collecting and sorting them all. */
const COMMON = 5000;
const TRIGRAM = ".tri";
/** Rows read at a time when everything is copied. */
const BATCH = 500;

/** A question that takes longer than this many milliseconds, twice and not far apart, is asked to another process from then on. */
const SLOW_MS = 8;
/** Once is enough beyond this: shorter than that, it may be the computer that stopped for a moment. */
const SURELY_SLOW_MS = 40;
/** In a smaller file nothing takes long enough to ask elsewhere before having seen it. */
const LARGE_FILE = 16 * 1024 * 1024;
/** Going through a table with fewer records than this is quick, whatever else the file holds. */
const LARGE_TABLE = 5000;
/** Quick answers in a row before a question comes back to the server, or before a slow one is forgotten. */
const CALM = 20;
/** Queries kept ready. */
const READY = 300;

function columnSql(c: Column): string {
  let sql = `${q(c.name)} ${c.type}`;
  if (c.key) return `${sql} PRIMARY KEY${c.type === "INTEGER" ? " AUTOINCREMENT" : ""}`;
  if (c.required) sql += " NOT NULL";
  if (c.unique) sql += " UNIQUE";
  if (c.default) sql += ` DEFAULT ${c.default}`;
  if (c.check) sql += ` CHECK (${c.check})`;
  if (c.references) sql += ` REFERENCES ${q(c.references.table)}(${q(c.references.column)}) ON DELETE ${c.references.onDelete}`;
  return sql;
}
const createTable = (table: string, columns: Column[]) => `CREATE TABLE ${q(table)} (\n  ${columns.map(columnSql).join(",\n  ")}\n)`;
/** What ALTER TABLE can add. */
const isAddable = (c: Column) => !c.key && !c.unique && !(c.required && !c.default) && !(c.references && c.default);

export function openSqlite(path: string, options: { cacheMb?: number; readOnly?: boolean; limitMs?: number; mirror?: (raw: DatabaseSync) => Mirror } = {}): SqliteDatabase {
  const file = resolve(path);
  if (!options.readOnly) mkdirSync(dirname(file), { recursive: true });
  const raw = new DatabaseSync(file, { readOnly: !!options.readOnly });
  raw.exec(`${options.readOnly ? "" : "PRAGMA journal_mode = WAL; "}PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`);
  // Negative: kilobytes instead of pages.
  raw.exec(`PRAGMA cache_size = -${(options.cacheMb ?? 64) * 1024}`);
  const mirror = options.mirror?.(raw);

  /** Queries ready to be asked again: getting one ready takes longer than many of the answers. Those used last. */
  const prepared = new Map<string, ReturnType<typeof raw.prepare>>();
  function statement(sql: string) {
    let one = prepared.get(sql);
    if (one) prepared.delete(sql);
    else {
      one = raw.prepare(sql);
      // What changes the structure is not asked twice, and the others are got ready again after it.
      if (!/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|REPLACE)\b/i.test(sql)) {
        prepared.clear();
        return one;
      }
      if (prepared.size >= READY) prepared.delete(prepared.keys().next().value!);
    }
    prepared.set(sql, one);
    return one;
  }

  /* ---------- one connection, many requests */

  /**
   * There is one connection, and a request may wait between two of its writes. While a transaction is open what other
   * requests ask waits for its end: or it would become part of it, and go away with it if it fails.
   */
  const inside = new AsyncLocalStorage<Transaction>();
  let open: Transaction | null = null;
  let waiting: (() => void)[] = [];
  const isBusy = () => open !== null && inside.getStore() !== open;
  /** Always in a `while`: several wake together, and only the first finds the connection free. */
  const turn = () => new Promise<void>((next) => waiting.push(next));
  /** Writes to each table, by its name in lower case, and those that may have touched any. */
  const writes = new Map<string, number>();
  let anyWrites = 0;
  const count = (table: string) => void (table ? writes.set(table, (writes.get(table) ?? 0) + 1) : anyWrites++);
  /** After a statement that is not a question. */
  function wrote(sql: string) {
    const table = /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:"((?:[^"]|"")+)"|(\w+))(?!\s*\.)/i.exec(sql);
    const name = (table?.[1]?.replaceAll('""', '"') ?? table?.[2] ?? "").toLowerCase();
    count(name);
    // Nobody else sees it before the end, so it counts again then.
    open?.wrote.add(name);
  }
  const finish = () => {
    for (const table of open?.wrote ?? []) count(table);
    open = null;
    const next = waiting;
    waiting = [];
    for (const wake of next) wake();
  };

  /** With a mirror every write is part of a transaction, which is what it gets. VACUUM and PRAGMA are not writes. */
  const isAlone = (sql: string) => mirror !== undefined && inside.getStore() !== open && !/^\s*(PRAGMA|VACUUM)\b/i.test(sql);
  const recorded = <T>(sql: string, work: () => T): T => (open?.recording && inside.getStore() === open ? open.recording.statement(sql, work) : work());

  /* ---------- slow questions, in another process */

  /**
   * While SQLite looks, the whole server waits. What is known to take long is asked to a process beside it, which sees
   * everything written until then. Known from the last times, since the same question with other values is as a rule as
   * slow; and the first time, in a large file, from the way SQLite would answer and the size of the
   * tables.
   */
  const readers = openReaders(file, { limitMs: options.limitMs ?? 60_000 });
  interface Habit {
    away: boolean;
    /** Quick answers still needed to forget a slow one. */
    doubt: number;
    /** Quick answers in a row, and how many it takes: more each time it turns out slow again. */
    calm: number;
    needed: number;
    /** Milliseconds, the last time. */
    last: number;
  }
  const habits = new Map<string, Habit>();
  /** The same by the query as it is written, for those asked over and over. */
  const known = new Map<string, Habit>();

  function habitOf(sql: string): Habit {
    let habit = known.get(sql);
    if (habit) return habit;
    habit = formOf(sql);
    if (known.size >= 2000) known.clear();
    known.set(sql, habit);
    return habit;
  }
  /** Whether one of the tables it names may hold many records: the highest number given to one, which is found at once. */
  function readsLargeTable(sql: string) {
    for (const [, quoted, plain] of sql.matchAll(/\b(?:FROM|JOIN)\s+(?:"((?:[^"]|"")+)"|(\w+)(?!\s*\())/gi))
      try {
        const { last } = raw.prepare(`SELECT MAX(rowid) AS last FROM ${q(quoted?.replaceAll('""', '"') ?? plain)}`).get() as { last: number | null };
        if (Number(last) > LARGE_TABLE) return true;
      } catch {
        // A name given inside the query, not a table.
      }
    return false;
  }
  function formOf(sql: string): Habit {
    // Pages near each other are the same question, far ones are not.
    const key = sql.replace(/\b(LIMIT|OFFSET) (\d+)/g, (_, word, n) => `${word} ${n.length}`);
    let habit = habits.get(key);
    if (habit) return habit;
    habit = { away: false, doubt: 0, calm: 0, needed: CALM, last: 0 };
    try {
      const { size } = raw.prepare(`SELECT page_count * page_size AS size FROM pragma_page_count, pragma_page_size`).get() as { size: number };
      // The first rows of an index in order are quick, however many there are.
      const first = /\bLIMIT \d+/.test(sql) && !/\bWHERE\b/.test(sql);
      const long = first ? /^SCAN (?!CONSTANT)(?!.*USING (COVERING )?INDEX)|TEMP B-TREE/ : /^SCAN (?!CONSTANT)|TEMP B-TREE/;
      if (size > LARGE_FILE) habit.away = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().some((step) => long.test(String(step.detail))) && readsLargeTable(sql);
    } catch {
      // Not a query: asking it says why.
    }
    if (habits.size >= 2000) {
      habits.clear();
      known.clear();
    }
    habits.set(key, habit);
    return habit;
  }
  function took(habit: Habit, ms: number) {
    habit.last = ms;
    if (ms > SLOW_MS) {
      if (!habit.away && !habit.doubt && ms < SURELY_SLOW_MS) return void (habit.doubt = CALM);
      habit.doubt = 0;
      if (!habit.away && habit.needed < 5000) habit.needed *= 4;
      habit.away = true;
      habit.calm = 0;
    } else if (!habit.away) habit.doubt = Math.max(0, habit.doubt - 1);
    else if (++habit.calm >= habit.needed) {
      habit.away = false;
      habit.calm = 0;
    }
  }

  async function read<T>(question: Question, here: () => T): Promise<T> {
    // Its own transaction sees what it has written, nobody else does.
    const mine = open !== null && inside.getStore() === open;
    if (mine || options.readOnly || !/^\s*SELECT\b/i.test(question.sql)) {
      if (!/^\s*(SELECT|EXPLAIN)\b/i.test(question.sql) && isAlone(question.sql)) return transaction(() => read(question, here));
      while (isBusy()) await turn();
      const value = recorded(question.sql, here);
      if (!/^\s*(SELECT|PRAGMA|EXPLAIN)\b/i.test(question.sql)) wrote(question.sql);
      return value;
    }
    const habit = habitOf(question.sql);
    if (habit.away)
      try {
        const { value, ms } = await readers.ask<T>(question);
        took(habit, ms);
        return value;
      } catch (error) {
        if (!(error instanceof NoReaders)) throw error;
      }
    while (isBusy()) await turn();
    const from = performance.now();
    const value = here();
    took(habit, performance.now() - from);
    return value;
  }

  async function getAll<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const values = params.map(toParam);
    return read({ op: "all", sql, params: values }, () => statement(sql).all(...values) as T[]);
  }
  async function getOne<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const values = params.map(toParam);
    return read({ op: "get", sql, params: values }, () => statement(sql).get(...values) as T | undefined);
  }
  async function run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    if (isAlone(sql)) return transaction(() => run(sql, params));
    while (isBusy()) await turn();
    const { changes } = recorded(sql, () => statement(sql).run(...params.map(toParam)));
    wrote(sql);
    return { changes: Number(changes) };
  }
  async function insert(sql: string, params: unknown[] = []): Promise<number> {
    if (isAlone(sql)) return transaction(() => insert(sql, params));
    while (isBusy()) await turn();
    const { lastInsertRowid } = statement(sql).run(...params.map(toParam));
    wrote(sql);
    return Number(lastInsertRowid);
  }
  async function getEach<T>(sql: string, sets: unknown[][]): Promise<T[][]> {
    const values = sets.map((params) => params.map(toParam));
    return read({ op: "each", sql, sets: values }, () => {
      const one = statement(sql);
      return values.map((params) => one.all(...params) as T[]);
    });
  }
  async function runEach(sql: string, sets: unknown[][]): Promise<void> {
    if (isAlone(sql)) return transaction(() => runEach(sql, sets));
    while (isBusy()) await turn();
    const one = statement(sql);
    try {
      for (const params of sets) one.run(...params.map(toParam));
    } finally {
      wrote(sql);
    }
  }
  async function exec(sql: string): Promise<void> {
    if (isAlone(sql)) return transaction(() => exec(sql));
    while (isBusy()) await turn();
    prepared.clear();
    try {
      recorded(sql, () => raw.exec(sql));
    } finally {
      wrote("");
    }
  }

  async function transaction<T>(fn: () => T | Promise<T>, { rebuild = false } = {}): Promise<T> {
    const outer = inside.getStore();
    if (outer && outer === open) {
      const name = `sp_${outer.depth++}`;
      raw.exec(`SAVEPOINT ${name}`);
      const mark = outer.recording?.mark();
      try {
        const result = await fn();
        raw.exec(`RELEASE ${name}`);
        return result;
      } catch (error) {
        raw.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
        if (mark !== undefined) outer.recording!.undone(mark);
        throw error;
      } finally {
        outer.depth--;
      }
    }
    while (isBusy()) await turn();
    // SQLite only turns the keys off outside a transaction: on again before anybody else has a turn.
    if (rebuild) raw.exec("PRAGMA foreign_keys = OFF");
    try {
      raw.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (rebuild) raw.exec("PRAGMA foreign_keys = ON");
      throw error;
    }
    const mine: Transaction = (open = { depth: 0, wrote: new Set() });
    try {
      mine.recording = mirror?.begin();
      const result = await inside.run(mine, async () => fn());
      if (rebuild) {
        const broken = raw.prepare("PRAGMA foreign_key_check").all();
        if (broken.length) throw Object.assign(new Error("The change would break foreign keys"), { broken: broken.slice(0, 10) });
      }
      await mine.recording?.commit(mine.wrote);
      raw.exec("COMMIT");
      return result;
    } catch (error) {
      if (raw.isTransaction) raw.exec("ROLLBACK");
      throw error;
    } finally {
      mine.recording?.end();
      if (rebuild) raw.exec("PRAGMA foreign_keys = ON");
      finish();
    }
  }

  /* ---------- the structure */

  const tableExists = async (table: string) => !!(await getOne(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, [table]));
  const columns: Database["columns"] = async (table) =>
    (await getAll<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)`, [table])).map((c) => ({
      name: c.name,
      type: c.type,
      required: !!c.notnull,
      default: c.dflt_value,
      key: c.pk > 0,
    }));

  /** SQLite adds a column and little else: any other change copies the rows to a new table that takes the place of the old one. */
  const alterTable: Database["alterTable"] = async (table, before, after) => {
    const old = new Map(before.map((c) => [c.name, columnSql(c)]));
    const kept = new Set(after.map((c) => c.name));
    const added = after.filter((c) => !old.has(c.name));
    const rebuild = before.some((c) => !kept.has(c.name)) || after.some((c) => old.has(c.name) && old.get(c.name) !== columnSql(c)) || !added.every(isAddable);
    if (!rebuild) return { statements: added.map((c) => `ALTER TABLE ${q(table)} ADD COLUMN ${columnSql(c)}`), rebuild };
    const copy = `__sr_new_${table}`;
    const common = after.filter((c) => old.has(c.name)).map((c) => q(c.name)).join(", ");
    const statements = [createTable(copy, after)];
    if (common) statements.push(`INSERT INTO ${q(copy)} (${common}) SELECT ${common} FROM ${q(table)}`);
    statements.push(`DROP TABLE ${q(table)}`, `ALTER TABLE ${q(copy)} RENAME TO ${q(table)}`);
    return { statements, rebuild };
  };

  /* ---------- backups */

  const fileName = (path: string) => `'${path.replace(/'/g, "''")}'`;
  /** Copies every table of another file here. It never waits, so nobody sees it half done. */
  function copyFrom(path: string, keep: Set<string>) {
    const all = <T>(sql: string) => raw.prepare(sql).all() as T[];
    const shadow = /_(data|idx|content|docsize|config)$/;
    prepared.clear();
    raw.exec("PRAGMA foreign_keys = OFF");
    try {
      raw.exec(`ATTACH DATABASE ${fileName(path)} AS b`);
      try {
        const [check] = all<{ integrity_check: string }>(`PRAGMA b.integrity_check`);
        if (check?.integrity_check !== "ok") throw Object.assign(new Error("The backup is damaged"), { damaged: true });
        raw.exec("BEGIN IMMEDIATE");
        try {
          const live = all<{ name: string; type: string }>(`SELECT name, type FROM main.sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'`);
          // Search indexes are dropped and rebuilt from the data afterwards.
          for (const t of live) if (t.type === "view") raw.exec(`DROP VIEW IF EXISTS main.${q(t.name)}`);
          for (const t of live) if (t.type === "table" && t.name.startsWith("_sr_fts_") && t.name !== "_sr_fts_meta" && !shadow.test(t.name)) raw.exec(`DROP TABLE IF EXISTS main.${q(t.name)}`);
          for (const t of all<{ name: string }>(`SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`))
            if (!keep.has(t.name)) raw.exec(`DROP TABLE IF EXISTS main.${q(t.name)}`);
          const tables = all<{ name: string; sql: string }>(`SELECT name, sql FROM b.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL`).filter(
            (t) => (!keep.has(t.name) && !t.name.startsWith("_sr_fts_")) || t.name === "_sr_fts_meta",
          );
          for (const t of tables) {
            raw.exec(t.sql);
            raw.exec(`INSERT INTO main.${q(t.name)} SELECT * FROM b.${q(t.name)}`);
          }
          for (const o of all<{ sql: string }>(`SELECT sql FROM b.sqlite_master WHERE type IN ('index', 'trigger', 'view') AND sql IS NOT NULL AND tbl_name NOT LIKE '_sr_fts_%' AND name NOT LIKE '_sr_fts_%'`)) raw.exec(o.sql);
          if (all(`SELECT 1 FROM b.sqlite_master WHERE name = 'sqlite_sequence'`).length) {
            raw.exec(`DELETE FROM main.sqlite_sequence`);
            raw.exec(`INSERT INTO main.sqlite_sequence SELECT * FROM b.sqlite_sequence`);
          }
          const broken = all(`PRAGMA main.foreign_key_check`);
          if (broken.length) throw Object.assign(new Error("The backup has broken foreign keys"), { broken: broken.slice(0, 10) });
          raw.exec("COMMIT");
        } catch (error) {
          raw.exec("ROLLBACK");
          throw error;
        }
      } finally {
        raw.exec("DETACH DATABASE b");
      }
    } finally {
      raw.exec("PRAGMA foreign_keys = ON");
    }
  }

  /* ---------- text indexes: an FTS5 table of every three characters in a row, kept current by triggers */

  /**
   * `_sr_fts_<table>.<field>.tri`: the prefix that backups leave out; a name with a dot is never one of a model. Its
   * rowid is that of the record. Triggers keep it current, so writes that do not go through Stingray count too. It is
   * derived data: rebuilt when it does not match, never migrated.
   */
  const trigramName = (ix: TextIndex) => `_sr_fts_${ix.table}.${ix.column}${TRIGRAM}`;
  /** The column that is the rowid: an integer key is, a text one is not. */
  const rowidOf = (ix: TextIndex) => (ix.textKey ? "_rowid_" : q(ix.key));
  /** Indexes known to match their table: a query uses no other. */
  const ready = new Set<string>();

  function trigramTriggers(ix: TextIndex): Map<string, string> {
    const index = trigramName(ix);
    const [table, column, id] = [q(ix.table), q(ix.column), rowidOf(ix)];
    const remove = (row: string) => `DELETE FROM ${q(index)} WHERE rowid = ${row}.${id};`;
    const add = `INSERT INTO ${q(index)} (rowid, t) VALUES (new.${id}, new.${column});`;
    return new Map(
      [
        // The first DELETE is for INSERT OR REPLACE, which takes the old row away without telling the triggers.
        [`${index}.ai`, `AFTER INSERT ON ${table} BEGIN ${remove("new")} ${add} END`],
        [`${index}.ad`, `AFTER DELETE ON ${table} BEGIN ${remove("old")} END`],
        [`${index}.au`, `AFTER UPDATE OF ${q(ix.key)}, ${column} ON ${table} WHEN old.${id} IS NOT new.${id} OR old.${column} IS NOT new.${column} BEGIN ${remove("old")} ${remove("new")} ${add} END`],
      ].map(([name, rest]) => [name, `CREATE TRIGGER ${q(name)} ${rest}`]),
    );
  }

  const buildTrigrams = (ix: TextIndex, triggers: Map<string, string>) =>
    transaction(async () => {
      const index = trigramName(ix);
      for (const name of triggers.keys()) await exec(`DROP TRIGGER IF EXISTS ${q(name)}`);
      await exec(`DROP TABLE IF EXISTS ${q(index)}`);
      await exec(`CREATE VIRTUAL TABLE ${q(index)} USING fts5(t, content = '', contentless_delete = 1, tokenize = 'trigram')`);
      await exec(`INSERT INTO ${q(index)} (rowid, t) SELECT ${rowidOf(ix)}, ${q(ix.column)} FROM ${q(ix.table)}`);
      for (const sql of triggers.values()) await exec(sql);
    });

  /**
   * Whether the index holds the rows of the table. The last row is enough: with a text key, a VACUUM may number the rows
   * again, which closes the gaps and so moves the last one.
   */
  async function sameRows(ix: TextIndex) {
    const last = async (table: string, id: string) => (await getOne<{ n: number | null }>(`SELECT MAX(${id}) AS n FROM ${q(table)}`))!.n;
    return (await last(ix.table, rowidOf(ix))) === (await last(`${trigramName(ix)}_docsize`, "id"));
  }

  async function syncTextIndexes(indexes: TextIndex[]) {
    const existing = new Map((await getAll<{ name: string; sql: string }>(`SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'trigger')`)).map((o) => [o.name, o.sql]));
    const wanted = new Set<string>();
    for (const ix of indexes) {
      if (!existing.has(ix.table)) continue;
      const index = trigramName(ix);
      const triggers = trigramTriggers(ix);
      wanted.add(index);
      // A rebuild of the table drops the triggers, a rename rewrites them: either way they are no longer the same.
      if (existing.has(index) && [...triggers].every(([name, sql]) => existing.get(name) === sql) && (ready.has(index) || (await sameRows(ix)))) {
        ready.add(index);
        continue;
      }
      ready.delete(index);
      try {
        await buildTrigrams(ix, triggers);
        ready.add(index);
      } catch (error) {
        console.warn(`[stingray] text index of ${ix.table}.${ix.column}:`, (error as Error).message);
      }
    }
    for (const name of existing.keys()) {
      const index = /^(_sr_fts_.+\.tri)(\.a[iud])?$/.exec(name);
      if (!index || wanted.has(index[1])) continue;
      ready.delete(index[1]);
      await exec(`DROP ${index[2] ? "TRIGGER" : "TABLE"} IF EXISTS ${q(name)}`);
    }
  }

  /** Texts that had more than that, and until when to believe it: it decides how to look, never what is found. */
  const common = new Map<string, number>();
  async function textCondition(ix: TextIndex, text: string) {
    const index = trigramName(ix);
    if (!ready.has(index) || [...text].length < 3 || text.includes("\0")) return null;
    const param = `"${text.replace(/"/g, '""')}"`;
    const key = `${index} ${param}`;
    if ((common.get(key) ?? 0) > Date.now()) return null;
    const found = (await getOne<{ n: number }>(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${q(index)} WHERE ${q(index)} MATCH ? LIMIT ${COMMON + 1})`, [param]))!.n;
    if (found > COMMON) {
      if (common.size >= 1000) common.clear();
      common.set(key, Date.now() + 60_000);
      return null;
    }
    return { where: (alias: string) => `${alias}.${rowidOf(ix)} IN (SELECT rowid FROM ${q(index)} WHERE ${q(index)} MATCH ?)`, param };
  }

  return {
    kind: "sqlite",
    file,
    raw,
    mirror,
    getAll,
    getOne,
    run,
    insert,
    getEach,
    together: inTurn,
    runEach,
    exec,
    transaction,
    async close() {
      while (isBusy()) await turn();
      await readers.close();
      if (!options.readOnly) raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      raw.close();
    },

    sql: {
      ddl: (statement) => statement,
      // The column is declared COLLATE NOCASE.
      sameText: (column) => `${column} = ? COLLATE NOCASE`,
      like: (column, escape = true) => `${column} LIKE ?${escape ? " ESCAPE '\\'" : ""}`,
      jsonHas: (column) => `EXISTS (SELECT 1 FROM json_each(${column}) WHERE json_each.value = ?)`,
      common: (column) => `+${column}`,
      sortLater: (expression) => `+${expression}`,
      linkCost: 6,
      among: (column, query) => `${column} IN (${query})`,
      joinFrom: (left, right, on) => `${left} CROSS JOIN ${right} ON ${on}`,
      order: (expression, direction) => `${expression} ${direction.toUpperCase()}`,
      // SQLite keeps an integer key in every index by itself, a text one it does not.
      indexColumns: (names, key) => [...names, ...(key?.text ? [key] : [])].map((c) => q(c.name)).join(", "),
      // A transaction has the only connection.
      lockRow: "",
      // The triggers of a table made elsewhere may change the row after it is written: it is read again.
      returning: "",
      strict: false,
      keysFirst: true,
      name: (name) => name,
    },

    lastTook: (sql) => known.get(sql)?.last ?? 0,
    rowSets: options.readOnly
      ? undefined
      : {
          id: "_rowid_",
          version(tables) {
            if (open) return null;
            // Changes when another program has written to the file.
            const { data_version } = raw.prepare("PRAGMA data_version").get() as { data_version: number };
            return [data_version, anyWrites, ...tables.map((t) => writes.get(t) ?? 0)].join(" ");
          },
          ids: async (sql, params) => (await readers.ask<Uint32Array>({ op: "ids", sql, params: params.map(toParam) })).value,
          groups: async (sql, params, most) => (await readers.ask<Groups>({ op: "groups", sql, params: params.map(toParam), most })).value,
        },

    violation(error): Violation | null {
      const message = (error as Error)?.message ?? "";
      const found = /(UNIQUE|FOREIGN KEY|NOT NULL|CHECK) constraint failed.*/is.exec(message);
      if (!found) return null;
      const kind = { UNIQUE: "unique", "FOREIGN KEY": "foreignKey", "NOT NULL": "notNull", CHECK: "check" } as const;
      return { kind: kind[found[1].toUpperCase() as keyof typeof kind], message: found[0] };
    },

    version: async () => `SQLite ${(await getOne<{ v: string }>(`SELECT sqlite_version() AS v`))!.v}`,
    tables: async () =>
      (await getAll<{ name: string; type: string }>(`SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`)).map((t) => ({ name: t.name, view: t.type === "view" })),
    tableExists,
    columns,
    async addColumn(table, column, type) {
      if ((await columns(table)).some((c) => c.name === column)) return false;
      await exec(`ALTER TABLE ${q(table)} ADD COLUMN ${q(column)} ${type}`);
      return true;
    },
    foreignKeys: async (table) =>
      (await getAll<{ table: string; from: string; to: string | null; on_delete: string; on_update: string }>(`SELECT * FROM pragma_foreign_key_list(?)`, [table])).map((k) => ({
        column: k.from,
        table: k.table,
        target: k.to,
        onDelete: k.on_delete.toUpperCase(),
        onUpdate: k.on_update.toUpperCase(),
      })),
    uniqueColumns: async (table) =>
      (await getAll<{ name: string }>(`SELECT MIN(i.name) AS name FROM pragma_index_list(?) l JOIN pragma_index_info(l.name) i WHERE l."unique" = 1 AND l.partial = 0 GROUP BY l.name HAVING COUNT(*) = 1`, [table])).map((c) => c.name),
    indexes: async (table) => (await getAll<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`, [table])).map((i) => i.name),
    // The last number given: right, unless many rows were deleted. A view has none.
    rowCount: (table) => getOne<{ n: number | null }>(`SELECT MAX(_rowid_) AS n FROM ${q(table)}`).then((r) => r?.n ?? 0, () => null),
    startsIndex: async (table, column, whole = false) =>
      !!(await getOne(`SELECT 1 FROM pragma_index_list(?) l JOIN pragma_index_info(l.name) i WHERE i.seqno = 0${whole ? " AND l.partial = 0" : ""} AND i.name = ? COLLATE NOCASE`, [table, column])),
    createTable,
    alterTable,
    // A transaction already has the only connection.
    lock: async () => {},
    backupTo: (path) => exec(`VACUUM INTO ${fileName(path)}`),
    async restoreFrom(path, keep) {
      while (isBusy()) await turn();
      // Nobody else until the mirror has it too.
      open = { depth: 0, wrote: new Set([""]) };
      try {
        copyFrom(path, keep);
        await mirror?.replaceAll();
      } finally {
        finish();
      }
      ready.clear();
    },
    async snapshot(fn) {
      while (isBusy()) await turn();
      // A connection that only reads is not the one the server writes with.
      if (!options.readOnly) return transaction(fn);
      raw.exec("BEGIN");
      try {
        return await fn();
      } finally {
        raw.exec("COMMIT");
      }
    },
    async *batches(table, names) {
      let rows: Record<string, any>[] = [];
      for (const row of raw.prepare(`SELECT ${names.map(q).join(", ")} FROM ${q(table)}`).iterate()) {
        if (rows.push(row) < BATCH) continue;
        yield rows;
        rows = [];
      }
      if (rows.length) yield rows;
    },
    load: (table, names, rows) => runEach(`INSERT INTO ${q(table)} (${names.map(q).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, rows.map((r) => names.map((n) => r[n]))),
    // The transaction of a copy is a `rebuild`: its keys are already checked at the end.
    withoutKeys: (fn) => fn(),
    // Only a new file is ever filled here.
    attached: async () => [],
    async counters() {
      if (!(await getOne(`SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'`))) return new Map();
      return new Map((await getAll<{ name: string; seq: number }>(`SELECT name, seq FROM sqlite_sequence`)).map((r) => [r.name, r.seq]));
    },
    async setCounter(table, _key, last) {
      await run(`DELETE FROM sqlite_sequence WHERE name = ?`, [table]);
      await run(`INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)`, [table, last]);
    },
    structureVersion: async () => (await getOne<{ schema_version: number }>(`PRAGMA schema_version`))!.schema_version,
    async structure(): Promise<Structure> {
      return {
        // Not the triggers of the text indexes: they change nothing that a query can show.
        objects: (await getAll<{ type: "table" | "view" | "trigger"; name: string; tbl_name: string; sql: string | null }>(
          `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE '%.tri.a_'`,
        )).map((o) => ({ type: o.type, name: o.name, table: o.tbl_name, sql: o.sql ?? "" })),
        keys: (await getAll<{ child: string; parent: string; on_delete: string; on_update: string }>(
          `SELECT m.name AS child, f."table" AS parent, f.on_delete, f.on_update FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f WHERE m.type = 'table'`,
        )).map((k) => ({ child: k.child, parent: k.parent, onDelete: k.on_delete.toUpperCase(), onUpdate: k.on_update.toUpperCase() })),
      };
    },
    // Quick on big tables too: it reads a sample.
    optimize: (everything) => exec(`PRAGMA optimize${everything ? " = 0x10012" : ""}`),

    search: {
      async create(table, fields) {
        const names = Array.from({ length: fields }, (_, i) => `f${i}`);
        await exec(`DROP TABLE IF EXISTS ${q(table)}; CREATE VIRTUAL TABLE ${q(table)} USING fts5(record_id UNINDEXED, ${names.join(", ")}, tokenize = 'unicode61 remove_diacritics 2')`);
      },
      drop: (table) => exec(`DROP TABLE IF EXISTS ${q(table)}`),
      async add(table, rows) {
        if (!rows.length) return;
        const names = rows[0].texts.map((_, i) => `f${i}`);
        await runEach(`INSERT INTO ${q(table)} (record_id, ${names.join(", ")}) VALUES (?${", ?".repeat(names.length)})`, rows.map((r) => [r.id, ...r.texts]));
      },
      async put(table, { id, texts }) {
        while (isBusy()) await turn();
        // Not a transaction: nothing waits between the two.
        const names = texts.map((_, i) => `f${i}`);
        raw.prepare(`DELETE FROM ${q(table)} WHERE record_id = ?`).run(id);
        raw.prepare(`INSERT INTO ${q(table)} (record_id, ${names.join(", ")}) VALUES (?${", ?".repeat(names.length)})`).run(id, ...texts);
      },
      async remove(table, id) {
        await run(`DELETE FROM ${q(table)} WHERE record_id = ?`, [id]);
      },
      match(table, fields, words, key) {
        const name = q(table);
        return {
          where: `${key} IN (SELECT record_id FROM ${name} WHERE ${name} MATCH ?)`,
          rank: `(SELECT rank FROM ${name} WHERE ${name} MATCH ? AND record_id = ${key})`,
          // Quoted, so that an operator typed by the user is a word like the others.
          param: `{${fields.map((i) => `f${i}`).join(" ")}} : (${words.map((w) => `"${w}"*`).join(" AND ")})`,
        };
      },
    },
    syncTextIndexes,
    textCondition,
  };
}
