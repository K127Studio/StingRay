// Text indexes: the same answers as without one, kept current by every way of writing, on a real server.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./harness.js";
import { onPostgres, openDatabase } from "./db.js";
import type { Database } from "../src/lib/db/types.js";

let s: Awaited<ReturnType<typeof startServer>>;
let db: Database;
before(async () => {
  s = await startServer("textindex", {});
  db = await openDatabase(s.database);
});
after(async () => {
  await db?.close();
  await s?.stop();
});

const save = (name: string, fields: any[], extra: object = {}, opts: object = {}) => s.ok("PUT", `/system/models/${name}`, { model: { name, fields, ...extra }, ...opts });
const titles = async (model: string, where: object) => (await s.ok("POST", `/api/${model}/query`, { where, limit: 100, orderBy: { id: "asc" } })).data.map((r: any) => r.title);
/** The fields of a table that have one. */
const indexedFields = async (table: string) =>
  onPostgres
    ? (await db.getAll<{ name: string }>(`SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND indexname LIKE ?`, [`tx.${table}.%`])).map((r) => r.name.slice(table.length + 4)).sort()
    : (await db.getAll<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ORDER BY name`, [`_sr_fts_${table}.%.tri`])).map((r) => r.name.slice(table.length + 9, -4));
const triggers = async (like: string) => (await db.getAll<{ name: string }>(`SELECT name FROM sqlite_master WHERE name LIKE ? ORDER BY name`, [like])).map((r) => r.name);
const title = { name: "title", type: "string" };
const indexed = { ...title, textIndex: true };

const WORDS = ["Manta ray", "manta RAY 100%", "a_b_c", "axbxc", "say \"hi\" now", "it's", "back\\slash", "Perché no", "PERCHÉ NO", "日本語のタイトル", "🐟🐠🐡 fish", "ab", "", "line\nbreak", "x".repeat(300), "AND OR NOT", "* ^ - : ()"];

for (const key of ["INTEGER", "TEXT"] as const)
  test(`the same answers with and without the index (${key} key)`, async () => {
    const [plain, fast] = [`plain_${key.toLowerCase()}`, `fast_${key.toLowerCase()}`];
    for (const [name, field] of [[plain, title], [fast, indexed]] as const) {
      await save(name, [field], { primaryKeyType: key });
      for (const [i, t] of [...WORDS, null].entries()) await s.ok("POST", `/api/${name}`, { ...(key === "TEXT" && { id: `k${String(i).padStart(2, "0")}` }), title: t });
    }
    assert.deepEqual(await indexedFields(fast), ["title"]);
    assert.deepEqual(await indexedFields(plain), []);
    const pieces = new Set(["ray", "RAY", "anta r", "100%", "%", "_b_", "a_b", "\"hi\"", "t's", "\\sl", "ché", "CHÉ", "日本語", "タイトル", "🐟🐠🐡", "🐟", "ab", "", "e\nb", "xxxx", "OR N", "^ -", "zzz", "* ^"]);
    for (const text of pieces)
      for (const op of ["_contains", "_startsWith", "_endsWith", "_ncontains"]) assert.deepEqual(await titles(fast, { title: { [op]: text } }), await titles(plain, { title: { [op]: text } }), `${op} ${JSON.stringify(text)}`);
    const mixed = { _or: [{ title: { _contains: "manta" } }, { _not: { title: { _contains: "x" } } }], title: { _contains: "ant", _endsWith: "ray" } };
    assert.deepEqual(await titles(fast, mixed), await titles(plain, mixed));
  });

test("creating, changing, deleting, and SQL from outside all reach the index", async () => {
  await save("post", [indexed, { name: "views", type: "integer" }], { softDelete: false });
  const count = async (text: string) =>
    onPostgres
      ? (await titles("post", { title: { _contains: text } })).length
      : (await db.getOne<{ n: number }>(`SELECT COUNT(*) AS n FROM "_sr_fts_post.title.tri" WHERE "_sr_fts_post.title.tri" MATCH ?`, [`"${text}"`]))!.n;
  const a = await s.ok("POST", "/api/post", { title: "first whale" });
  const b = await s.ok("POST", "/api/post", { title: "second whale" });
  assert.equal(b.data.id, a.data.id + 1, "the triggers do not disturb the id of a new record");
  await s.ok("PATCH", `/api/post/${a.data.id}`, { title: "first shark" });
  assert.deepEqual(await titles("post", { title: { _contains: "whale" } }), ["second whale"]);
  assert.deepEqual(await titles("post", { title: { _contains: "shark" } }), ["first shark"]);
  await s.ok("PATCH", `/api/post/${a.data.id}`, { views: 3 });
  await s.ok("DELETE", `/api/post/${b.data.id}`);
  assert.deepEqual([await count("whale"), await count("shark")], [0, 1]);
  await db.run(`INSERT INTO post (id, title) VALUES (50, 'outside whale')`);
  await db.run(onPostgres ? `UPDATE post SET title = 'outside squid' WHERE id = 50` : `INSERT OR REPLACE INTO post (id, title) VALUES (50, 'outside squid')`);
  await db.run(`UPDATE post SET id = 60 WHERE id = 50`);
  assert.deepEqual([await count("whale"), await count("squid")], [0, 1]);
  assert.deepEqual(await titles("post", { title: { _contains: "squid" } }), ["outside squid"]);
});

test("a text in very many records gives the same answers", async () => {
  await save("many", [indexed]);
  await db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6000) INSERT INTO many (title) SELECT 'common ' || i FROM n`);
  const total = async (text: string) => (await s.ok("POST", "/api/many/query", { where: { title: { _contains: text } }, limit: 1, count: true })).meta.total;
  assert.deepEqual([await total("common"), await total("common 599"), await total("5999")], [6000, 11, 1]);
});

test("it follows renames, rebuilds, and goes away with the option, the field or the model", async () => {
  const other = { name: "other", type: "string" };
  await save("page", [indexed, other]);
  await s.ok("POST", "/api/page", { title: "coral reef", other: "sandy beach" });
  // The names shift: "title" is now another column.
  await save("page", [{ ...indexed, name: "heading" }, title], {}, { renames: { title: "heading", other: "title" } });
  assert.deepEqual(await indexedFields("page"), ["heading"]);
  const found = (text: string) => titles("page", { heading: { _contains: text } });
  assert.deepEqual([await found("reef"), await found("beach")], [["sandy beach"], []]);
  // A required field rebuilds the table, a new table name moves it.
  await save("page", [{ ...indexed, name: "heading", required: true }, title]);
  await s.ok("POST", "/api/page", { title: "second", heading: "high reef" });
  assert.deepEqual(await found("reef"), ["sandy beach", "second"]);
  await save("page", [{ ...indexed, name: "heading", required: true }, title], { table: "pages" });
  await s.ok("POST", "/api/page", { title: "third", heading: "deep reef" });
  assert.deepEqual(await found("reef"), ["sandy beach", "second", "third"]);
  assert.deepEqual(await indexedFields("pages"), ["heading"]);
  if (!onPostgres) assert.deepEqual(await triggers("_sr_fts_page%.tri.a_"), ["_sr_fts_pages.heading.tri.ad", "_sr_fts_pages.heading.tri.ai", "_sr_fts_pages.heading.tri.au"]);
  assert.deepEqual(await indexedFields("page"), []);
  await save("page", [{ ...title, name: "heading", required: true }, title], { table: "pages" });
  assert.deepEqual(await indexedFields("pages"), []);
  if (!onPostgres) assert.deepEqual(await triggers("_sr_fts_page%"), []);
  await save("page", [{ ...indexed, name: "heading", required: true }, title], { table: "pages" });
  await s.ok("DELETE", "/system/models/page");
  assert.deepEqual(await indexedFields("pages"), []);
  if (!onPostgres) assert.deepEqual(await triggers("_sr_fts_page%"), []);
});

test("only string and text fields have one", async () => {
  const { model } = await save("kinds", [{ name: "n", type: "integer", textIndex: true }, { name: "secret", type: "password", textIndex: true }, { name: "body", type: "text", textIndex: true }]);
  assert.deepEqual(model.fields.map((f: any) => f.textIndex), [undefined, undefined, true]);
});

test("a restored backup has its index again", async () => {
  await save("fish", [{ ...indexed, name: "title" }, { ...indexed, name: "meta_data" }]);
  await s.ok("POST", "/api/fish", { title: "blue marlin", meta_data: "large" });
  const backup = await s.ok("POST", "/system/backups", { content: "db" });
  await s.ok("PATCH", "/api/fish/1", { title: "red snapper" });
  await s.ok("POST", `/system/backups/${encodeURIComponent((backup.data ?? backup).name)}/restore`, {});
  assert.deepEqual(await titles("fish", { title: { _contains: "marlin" }, meta_data: { _contains: "arg" } }), ["blue marlin"]);
  assert.deepEqual(await titles("fish", { title: { _contains: "snapper" } }), []);
  await s.ok("POST", "/api/fish", { title: "striped marlin", meta_data: "larger" });
  assert.deepEqual(await titles("fish", { title: { _contains: "marlin" } }), ["blue marlin", "striped marlin"]);
});
