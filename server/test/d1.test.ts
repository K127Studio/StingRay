import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { D1Refused, openD1, type D1Client } from "../src/lib/db/d1.js";
import { q } from "../src/lib/db/types.js";

/** A D1 in memory: a batch is all or nothing. `trouble` decides what goes wrong with one. */
function fakeD1() {
  const db = new DatabaseSync(":memory:");
  let trouble: ((done: boolean) => void) | null = null;
  const client: D1Client & { batches: number } = {
    batches: 0,
    async batch(statements) {
      client.batches++;
      const writes = statements.some((s) => /^UPDATE _stingray_writer/.test(s.sql));
      if (writes) trouble?.(false);
      db.exec("BEGIN");
      let out;
      try {
        out = statements.map(({ sql, params = [] }) => {
          assert.ok(params.length <= 100, "D1 takes 100 parameters");
          assert.ok(sql.length <= 100_000, "D1 takes 100 kB of SQL");
          for (const p of params) assert.ok(!(typeof p === "string") || Buffer.byteLength(p) <= 2_000_000, "D1 takes 2 MB in a value");
          return JSON.parse(JSON.stringify(db.prepare(sql).all(...params), (_, v) => (v instanceof Uint8Array ? [...v] : v)));
        });
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw new D1Refused((error as Error).message);
      }
      if (writes) trouble?.(true);
      return out;
    },
  };
  return { db, client, trouble: (t: typeof trouble) => void (trouble = t) };
}

const dir = mkdtempSync(join(tmpdir(), "stingray-d1-"));
const opened = new Set<DatabaseSync>();
test.after(() => {
  for (const raw of opened) if (raw.isOpen) raw.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
});
let n = 0;
async function start(client: D1Client) {
  const lost: string[] = [];
  const db = await openD1({ client, file: join(dir, `${n++}.db`), lost: (e) => lost.push(e.message) });
  opened.add(db.raw);
  return { db, lost };
}

const rowsOf = (db: DatabaseSync, table: string) => db.prepare(`SELECT * FROM ${q(table)}`).all().map((r) => JSON.stringify(r, (_, v) => (v instanceof Uint8Array ? [...v] : v))).sort();
const tablesOf = (db: DatabaseSync) =>
  (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_stingray\\_%' ESCAPE '\\' AND name NOT LIKE '\\_sr\\_fts\\_%' ESCAPE '\\' ORDER BY name`).all() as { name: string }[]).map((t) => t.name);
/** D1 holds exactly what the copy does. */
function same(copy: DatabaseSync, d1: DatabaseSync, when: string) {
  assert.deepEqual(tablesOf(d1), tablesOf(copy), `tables ${when}`);
  for (const t of tablesOf(copy)) assert.deepEqual(rowsOf(d1, t), rowsOf(copy, t), `${t} ${when}`);
}

const SCHEMA = `
  CREATE TABLE authors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, score REAL, photo BLOB, n INTEGER);
  CREATE TABLE posts (id TEXT PRIMARY KEY, author INTEGER REFERENCES authors(id) ON DELETE CASCADE, title TEXT);
  CREATE TABLE tags (post TEXT REFERENCES posts(id) ON DELETE CASCADE, tag TEXT, PRIMARY KEY (post, tag));
  CREATE TABLE notes (text TEXT);
  CREATE INDEX by_title ON posts (title);
  CREATE TRIGGER count_posts AFTER INSERT ON posts BEGIN UPDATE authors SET n = COALESCE(n, 0) + 1 WHERE id = new.author; END;`;

test("D1 holds what the copy does, after every kind of write and after a restart", async () => {
  const d1 = fakeD1();
  const { db } = await start(d1.client);
  const step = async (name: string, work: () => Promise<unknown>) => {
    await work();
    same(db.raw, d1.db, name);
  };
  await step("structure", () => db.exec(SCHEMA));
  await step("insert", async () => {
    assert.equal(await db.insert(`INSERT INTO authors (name, score) VALUES (?, ?)`, ["Ada", 0.1 + 0.2]), 1);
    assert.equal(await db.insert(`INSERT INTO authors (name, score, photo) VALUES (?, ?, ?)`, ["nul \0 'quote' \"x\" è 🦐", 2, new Uint8Array([0, 255, 7])]), 2);
    await db.runEach(`INSERT INTO posts VALUES (?, ?, ?)`, [["a", 1, "{\"json\": [1]}"], ["b", 1, ""], ["c", 2, null], ["d\0", 2, "1.0"]]);
    await db.runEach(`INSERT INTO tags VALUES (?, ?)`, [["a", "x"], ["a", "y"], ["c", "x"], ["d\0", "z"]]);
  });
  assert.equal((await db.getOne(`SELECT n FROM authors WHERE id = 1`))!.n, 2, "the trigger ran once");
  await step("tables without a key", () => db.run(`INSERT INTO notes VALUES (?)`, ["hello"]));
  await step("update", () => db.run(`UPDATE authors SET score = score * 1.5, name = name || '!'`));
  await step("update of a key", () => db.run(`UPDATE tags SET tag = 'w' WHERE tag = 'y'`));
  await step("transaction that reads what it wrote", () =>
    db.transaction(async () => {
      const id = await db.insert(`INSERT INTO authors (name) VALUES ('Bob')`);
      assert.equal((await db.getOne(`SELECT name FROM authors WHERE id = ?`, [id]))!.name, "Bob");
      await db.run(`INSERT INTO posts VALUES ('e', ?, 'E')`, [id]);
      await db.transaction(async () => {
        await db.run(`DELETE FROM posts`);
        throw new Error("no");
      }).catch(() => {});
      await db.run(`UPDATE posts SET title = 'E2' WHERE id = 'e'`);
    }));
  assert.equal((await db.getAll(`SELECT 1 FROM posts`)).length, 5);
  await step("cascade", () => db.run(`DELETE FROM authors WHERE id = 1`));
  assert.equal((await db.getAll(`SELECT 1 FROM tags WHERE post = 'a'`)).length, 0);
  await step("RETURNING", () => db.getAll(`INSERT INTO notes VALUES ('r') RETURNING text`));
  await step("structure inside a part that fails", () =>
    db.transaction(async () => {
      await db.run(`UPDATE authors SET n = 50 WHERE id = 2`);
      await db.transaction(async () => {
        await db.run(`UPDATE authors SET n = 60 WHERE id = 2`);
        await db.exec(`CREATE TABLE gone (x INTEGER PRIMARY KEY)`);
        throw new Error("no");
      }).catch(() => {});
      await db.run(`UPDATE authors SET score = 9 WHERE id = 2`);
    }));
  assert.equal((await db.getOne(`SELECT n FROM authors WHERE id = 2`))!.n, 50);
  await step("rows before and after a structure change", () =>
    db.transaction(async () => {
      await db.run(`INSERT INTO posts VALUES ('f', 2, 'F')`);
      await db.exec(`CREATE TABLE later (id INTEGER PRIMARY KEY, t TEXT)`);
      await db.run(`UPDATE posts SET title = 'F2' WHERE id = 'f'`);
      await db.run(`INSERT INTO later VALUES (1, 'x')`);
    }));
  await step("new column", () => db.exec(`ALTER TABLE authors ADD COLUMN city TEXT DEFAULT 'Rome'`));
  const columns = (required: boolean) => [
    { name: "id", type: "TEXT" as const, key: true },
    { name: "author", type: "INTEGER" as const, references: { table: "authors", column: "id", onDelete: "CASCADE" } },
    { name: "title", type: "TEXT" as const, default: required ? "'-'" : null },
  ];
  await step("table replaced by a copy", async () => {
    const { statements, rebuild } = await db.alterTable("posts", columns(false), columns(true));
    assert.equal(rebuild, true);
    await db.transaction(async () => {
      for (const s of statements) await db.exec(s);
    }, { rebuild });
  });
  assert.ok((await db.getAll(`SELECT 1 FROM tags`)).length > 0, "the rebuild did not empty the tables that point at it");
  await step("dropped table", () => db.exec(`DROP TABLE posts`));
  await step("large rows", async () => {
    await db.runEach(`INSERT INTO later VALUES (?, ?)`, Array.from({ length: 30 }, (_, i) => [100 + i, "\"è".repeat(100_000)]));
    await db.run(`INSERT INTO later VALUES (5000, ?)`, ["\n".repeat(1_500_000)]);
  });
  await step("large table replaced, in several trips", () => db.exec(`ALTER TABLE later ADD COLUMN more TEXT`));
  await assert.rejects(db.run(`INSERT INTO later VALUES (6000, ?, NULL)`, ["x".repeat(2_100_000)]), /too large/);
  await assert.rejects(db.run(`INSERT INTO authors (name, n) VALUES ('big', ?)`, [2n ** 60n]), /store it as text/);
  same(db.raw, d1.db, "after refusals");
  const big = await db.insert(`INSERT INTO authors (name) VALUES ('last')`);
  await db.run(`DELETE FROM authors WHERE id = ?`, [big]);

  const before = new Map(tablesOf(db.raw).map((t) => [t, rowsOf(db.raw, t)]));
  const again = await start(d1.client);
  for (const [t, rows] of before) assert.deepEqual(rowsOf(again.db.raw, t), rows, `${t} after the restart`);
  assert.equal(await again.db.insert(`INSERT INTO authors (name) VALUES ('new')`), big + 1, "a deleted record's number is not given again");
  const sql = (d: DatabaseSync) => d.prepare(`SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY 1, 2`).all().map((r) => JSON.stringify(r));
  assert.deepEqual(sql(again.db.raw), sql(db.raw));
  await assert.rejects(again.db.run(`INSERT INTO tags VALUES ('missing', 't')`), /FOREIGN KEY|no such table/);
  await again.db.close();
  await db.close();
});

test("a server that was replaced writes nothing more, and says so", async () => {
  const d1 = fakeD1();
  const one = await start(d1.client);
  await one.db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`);
  await one.db.run(`INSERT INTO t VALUES (1, 'one')`);
  const two = await start(d1.client);
  await assert.rejects(one.db.run(`UPDATE t SET v = 'old server'`), /another Stingray/);
  assert.equal((await one.db.getOne(`SELECT v FROM t`))!.v, "one", "undone in the copy too");
  assert.equal(one.lost.length, 1);
  await two.db.run(`UPDATE t SET v = 'two'`);
  assert.equal(d1.db.prepare(`SELECT v FROM t`).get()!.v, "two");
  assert.deepEqual(two.lost, []);
  await one.db.close();
  await two.db.close();
});

test("an answer lost on the way does not write twice, nor lose the write", async () => {
  const d1 = fakeD1();
  const { db, lost } = await start(d1.client);
  await db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)`);
  let times = 1;
  d1.trouble((done) => {
    if (done && times-- > 0) throw new Error("connection closed");
  });
  await db.run(`INSERT INTO t (v) VALUES ('done, answer lost')`);
  times = 1;
  d1.trouble((done) => {
    if (!done && times-- > 0) throw new Error("connection refused");
  });
  await db.run(`INSERT INTO t (v) VALUES ('second try')`);
  same(db.raw, d1.db, "after the troubles");
  assert.equal(d1.db.prepare(`SELECT COUNT(*) AS n FROM t`).get()!.n, 2);
  assert.deepEqual(lost, []);
  await db.close();
});

test("when D1 stays away the write fails and the server stops", async () => {
  const d1 = fakeD1();
  const { db, lost } = await start(d1.client);
  await db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`);
  d1.trouble((done) => {
    if (!done) throw new Error("connection refused");
  });
  await assert.rejects(db.run(`INSERT INTO t VALUES (1, 'x')`), /does not answer/);
  assert.equal(lost.length, 1);
  assert.equal(await db.getOne(`SELECT 1 FROM t`), undefined);
  await db.close();
});

test("search indexes stay out of D1, and writes to them alone do not go there", async () => {
  const d1 = fakeD1();
  const { db } = await start(d1.client);
  await db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)`);
  await db.syncTextIndexes([{ table: "t", column: "v", key: "id", textKey: false }]);
  await db.search.create("_sr_fts_t", 1);
  await db.run(`INSERT INTO t VALUES (1, 'manta ray')`);
  const before = d1.client.batches;
  await db.search.put("_sr_fts_t", { id: "1", texts: ["manta ray"] });
  await db.search.add("_sr_fts_t", [{ id: "2", texts: ["x"] }]);
  assert.equal(d1.client.batches, before);
  assert.ok(await db.textCondition({ table: "t", column: "v", key: "id", textKey: false }, "anta"));
  same(db.raw, d1.db, "with indexes");
  const again = await start(d1.client);
  assert.equal(await again.db.tableExists("_sr_fts_t"), false);
  await again.db.run(`INSERT INTO t VALUES (2, 'no trigger left behind')`);
  await again.db.close();
  await db.close();
});

test("everything replaced by a backup goes to D1 too", async () => {
  const d1 = fakeD1();
  const { db } = await start(d1.client);
  await db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE keep (id INTEGER PRIMARY KEY)`);
  await db.run(`INSERT INTO t VALUES (1, 'saved')`);
  const file = join(dir, "backup.db");
  await db.backupTo(file);
  await db.run(`UPDATE t SET v = 'later'`);
  await db.run(`INSERT INTO keep VALUES (7)`);
  await db.restoreFrom(file, new Set(["keep"]));
  assert.equal(d1.db.prepare(`SELECT v FROM t`).get()!.v, "saved");
  assert.equal(d1.db.prepare(`SELECT id FROM keep`).get()!.id, 7);
  same(db.raw, d1.db, "after the restore");
  await db.run(`UPDATE t SET v = 'goes on'`);
  same(db.raw, d1.db, "after another write");
  await db.close();
});

test("a start waits for D1 to answer", async () => {
  const d1 = fakeD1();
  let away = 2;
  const { db } = await start({ batch: async (statements) => (away-- > 0 ? Promise.reject(new Error("fetch failed")) : d1.client.batch(statements)) });
  await db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY)`);
  same(db.raw, d1.db, "after a late start");
  await db.close();
});
