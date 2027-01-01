// Slow questions to SQLite go to another process: same answers, and nobody waits for them.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/lib/db/sqlite.js";

const dir = mkdtempSync(join(tmpdir(), "stingray-readers-"));
const db = openSqlite(join(dir, "db.sqlite"), { limitMs: 1500 });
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
  assert.equal((await count(400_000))!.n, 400_000); // here, and now it is known to be slow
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
  const sql = `SELECT *, (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 400000) SELECT COUNT(*) FROM c) AS n FROM item ORDER BY id`;
  const here = await db.getAll(sql);
  const there = await db.getAll(sql);
  assert.deepEqual(there.map((r) => ({ ...r })), here.map((r) => ({ ...r })));
  assert.deepEqual([...there[0].data], [1, 2, 3]);
});

test("one that takes too long is stopped, and the next ones are answered", async () => {
  const from = performance.now();
  await assert.rejects(count(2_000_000_000), (e: any) => e.code === "QUERY_TIMEOUT");
  assert.ok(performance.now() - from < 6000);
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
