// Slow questions to SQLite go to another process: same answers, and nobody waits for them.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/lib/db/sqlite.js";

const dir = mkdtempSync(join(tmpdir(), "stingray-readers-"));
const db = openSqlite(join(dir, "db.sqlite"), { limitMs: 5000 });
after(async () => {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});
/** Counts up to the number given: as slow as one wants. */
const COUNT = "SELECT (SELECT COUNT(*) FROM item) AS items, (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?) SELECT COUNT(*) FROM c) AS n";
const count = (n: number) => db.getOne<{ items: number; n: number }>(COUNT, [n]);

test("a slow question does not hold up the others", async () => {
  await db.exec(`CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT, data BLOB)`);
  await db.run(`INSERT INTO item (name, data) VALUES (?, ?)`, ["first", new Uint8Array([1, 2, 3])]);
  assert.equal((await count(2_000_000))!.n, 2_000_000); // here, and now it is known to be slow
  let done = false;
  const slow = count(1_000_000).then((r) => ((done = true), r));
  let quick = 0;
  while (!done) {
    await db.getOne(`SELECT name FROM item WHERE id = 1`);
    quick++;
    await new Promise((next) => setImmediate(next));
  }
  assert.ok(quick > 20, `${quick} answers meanwhile`);
  assert.equal((await slow)!.n, 1_000_000);
});

test("it sees what was written before it, and a transaction sees its own writes", async () => {
  await db.run(`INSERT INTO item (name) VALUES ('second')`);
  assert.equal((await count(1000))!.items, 2);
  await assert.rejects(
    db.transaction(async () => {
      await db.run(`INSERT INTO item (name) VALUES ('third')`);
      assert.equal((await count(1000))!.items, 3);
      throw new Error("undone");
    }),
    /undone/,
  );
  assert.equal((await count(1000))!.items, 2);
});

test("values come back as they are", async () => {
  const sql = `SELECT *, (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 2000000) SELECT COUNT(*) FROM c) AS n FROM item ORDER BY id`;
  const here = await db.getAll(sql);
  const there = await db.getAll(sql);
  assert.deepEqual(there.map((r) => ({ ...r })), here.map((r) => ({ ...r })));
  assert.deepEqual([...there[0].data], [1, 2, 3]);
});

test("one that takes too long is stopped, and the next ones are answered", async () => {
  const from = performance.now();
  await assert.rejects(count(2_000_000_000), (e: any) => e.code === "QUERY_TIMEOUT");
  assert.ok(performance.now() - from < 15_000);
  assert.equal((await count(1000))!.n, 1000);
});

test("a query asked before sees the structure as it is now", async () => {
  const sql = "SELECT * FROM shape ORDER BY id";
  await db.exec("CREATE TABLE shape (id INTEGER PRIMARY KEY, a TEXT)");
  await db.run("INSERT INTO shape (a) VALUES (?)", ["x"]);
  const all = async () => (await db.getAll(sql)).map((r) => ({ ...r }));
  assert.deepEqual(await all(), [{ id: 1, a: "x" }]);
  await db.run("ALTER TABLE shape ADD COLUMN b TEXT DEFAULT 'y'");
  assert.deepEqual(await all(), [{ id: 1, a: "x", b: "y" }]);
  await db.exec("DROP TABLE shape; CREATE TABLE shape (id INTEGER PRIMARY KEY, c TEXT)");
  assert.deepEqual(await all(), []);
  await db.run("INSERT INTO shape (c) VALUES (?)", ["z"]);
  assert.deepEqual(await all(), [{ id: 1, c: "z" }]);
});

test("more queries than are kept ready", async () => {
  for (let round = 0; round < 2; round++) for (let i = 0; i < 400; i++) assert.equal((await db.getOne<{ n: number }>(`SELECT ${i} AS n`))!.n, i);
});

test("in a large file, only going through a large table is asked to another process", async () => {
  const large = openSqlite(join(dir, "large.sqlite"));
  try {
    await large.exec("CREATE TABLE few (id INTEGER PRIMARY KEY, on_ INTEGER); CREATE TABLE many (id INTEGER PRIMARY KEY, data TEXT); INSERT INTO few (on_) VALUES (1)");
    await large.exec("INSERT INTO many (data) WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 10000) SELECT printf('%02000d', n) FROM c");
    /** A process is started at once, or not at all. */
    const away = async (sql: string) => {
      const answer = large.getAll(sql);
      const started = process.getActiveResourcesInfo().includes("ProcessWrap");
      await answer;
      return started;
    };
    assert.equal(await away("SELECT * FROM few WHERE on_ = 1"), false);
    assert.equal(await away(`SELECT name FROM sqlite_master WHERE type = 'table'`), false);
    assert.equal(await away(`SELECT id FROM "many" WHERE data = 'x'`), true);
  } finally {
    await large.close();
  }
});

test("closing waits for the processes even when nothing else keeps the server alive", () => {
  const program = `
    const { openReaders } = await import(${JSON.stringify(new URL("../src/lib/db/readers.ts", import.meta.url).href)});
    const readers = openReaders(${JSON.stringify(join(dir, "db.sqlite"))}, { limitMs: 0 });
    await readers.ask({ op: "all", sql: "SELECT 1", params: [] });
    await readers.close();
    console.log("closed");`;
  const out = execFileSync(process.execPath, ["--no-warnings", "--conditions=stingray-source", "--import", "tsx", "--input-type=module", "-e", program], { encoding: "utf8" });
  assert.equal(out.trim(), "closed");
});
