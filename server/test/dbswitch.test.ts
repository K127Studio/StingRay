// Moving everything from SQLite to PostgreSQL and back while the server runs. Needs STINGRAY_TEST_POSTGRES.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dropDatabase, newDatabase, onPostgres, openDatabase } from "./db.js";
import { startServer } from "./harness.js";

const skip = !onPostgres && "no PostgreSQL to test with";
let s: Awaited<ReturnType<typeof startServer>>;
const address = onPostgres ? newDatabase("") : "";
const url = onPostgres ? new URL(address) : null;
const schema = url?.searchParams.get("schema");

before(async () => {
  if (skip) return;
  s = await startServer("dbswitch", {}, { STINGRAY_DB: "db.sqlite" });
  url!.searchParams.delete("schema");
});
after(async () => {
  await s?.stop();
  if (!skip) await dropDatabase(address);
});

const status = () => s.ok("GET", "/system/database/switch");
async function move(input: object) {
  const r = await s.call("POST", "/system/database/switch", input);
  assert.equal(r.status, 202, JSON.stringify(r.json));
  for (let i = 0; i < 300; i++) {
    const now = await status();
    if (now.state !== "working") return assert.equal(now.state, "done", JSON.stringify(now)), now.report;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.fail("it never ended");
}
const active = async () => (await s.ok("GET", "/system/database")).active.driver;

/** What a visitor and an editor see. */
async function everything() {
  const read = (model: string, query: object = {}) => s.ok("POST", `/api/${model}/query`, { orderBy: { id: "asc" }, limit: 100, ...query });
  return {
    posts: (await read("post", { include: { author: true, tags: { orderBy: { id: "asc" } } } })).data,
    italian: (await read("post", { locale: "it" })).data,
    trash: (await read("post", { onlyDeleted: true })).data,
    codes: (await read("code")).data,
    found: (await read("post", { search: "manta" })).data.map((p: any) => p.id),
    models: (await s.ok("GET", "/system/schema/export")).models.sort((a: any, b: any) => (a.name < b.name ? -1 : 1)),
  };
}

test("everything goes to PostgreSQL and comes back the same", { skip }, async () => {
  const save = (name: string, fields: any[], extra: object = {}) => s.ok("PUT", `/system/models/${name}`, { model: { name, fields, ...extra } });
  await s.ok("PUT", "/system/settings/i18n", { locales: ["en", "it"], defaultLocale: "en" });
  await save("tag", [{ name: "name", type: "string", unique: true }]);
  await save("author", [{ name: "name", type: "string", required: true }]);
  await save("post", [{ name: "title", type: "string", required: true, textIndex: true }, { name: "price", type: "float" }, { name: "live", type: "boolean" }, { name: "data", type: "json" }, { name: "at", type: "datetime" }], {
    softDelete: true,
    search: { enabled: true, fields: ["title"] },
    i18n: { enabled: true, fields: ["title"] },
    relations: [{ name: "author", type: "belongsTo", target: "author" }, { name: "tags", type: "manyToMany", target: "tag" }],
  });
  // Each points at the other.
  await save("author", [{ name: "name", type: "string", required: true }], { relations: [{ name: "best", type: "belongsTo", target: "post" }] });
  await save("code", [{ name: "text", type: "string" }], { primaryKeyType: "TEXT" });
  const add = async (model: string, data: object) => (await s.ok("POST", `/api/${model}`, data)).data.id;
  const tags = [await add("tag", { name: "sea" }), await add("tag", { name: "Sky" })];
  const author = await add("author", { name: "Ada" });
  const first = await add("post", { title: "Manta ray 日本語 🐟", price: 1.1, live: true, data: { a: [1, "x'y", null] }, at: "2026-05-01T10:00:00.000Z", author_id: author, tags });
  await s.ok("PATCH", `/api/author/${author}`, { best_id: first });
  await s.ok("PATCH", `/api/post/${first}?locale=it`, { title: "Manta gigante" });
  await add("post", { title: "it's \\ \"quoted\"", price: 1e-9, live: false });
  const gone = await add("post", { title: "gone" });
  await s.ok("DELETE", `/api/post/${gone}`);
  const purged = await add("tag", { name: "short-lived" });
  await s.ok("DELETE", `/api/tag/${purged}`);
  await add("code", { id: "k-1", text: "x" });

  const before = await everything();
  assert.deepEqual(before.found, [first]);

  await s.ok("PUT", "/system/database", { driver: "postgres", mode: "url", url: url!.href, schema });
  assert.equal((await s.call("POST", "/system/database/switch", { to: "postgres", data: "keep" })).status, 409, "nothing there to use");
  const there = await move({ to: "postgres", data: "copy" });
  assert.ok(there.rows > 15);
  assert.equal(await active(), "postgres");
  assert.deepEqual(await everything(), before);
  assert.ok(!readFileSync(join(s.dir, "database.json"), "utf8").includes("postgres@"), "the address is not in clear");

  // Numbers go on from where they were, and constraints hold.
  assert.equal(await add("tag", { name: "new" }), purged + 1);
  assert.equal((await s.call("POST", "/api/tag", { name: "sea" })).status, 409);
  const db = await openDatabase(address);
  await assert.rejects(db.run(`INSERT INTO post (title, author_id) VALUES ('x', 999)`));
  await db.close();
  const now = await everything();

  const back = await move({ to: "sqlite", data: "copy" });
  assert.equal(await active(), "sqlite");
  assert.deepEqual(await everything(), now);
  assert.equal((await s.ok("POST", "/api/tag/query", { count: true })).meta.total, 3);
  assert.ok(!existsSync(join(s.dir, "database.json")));
  assert.ok(back.notes.some((n: string) => /before-/.test(n)));
  assert.equal(readdirSync(s.dir).filter((f) => /^db\.sqlite\.before-\d+$/.test(f)).length, 1, "the old file is kept");
});

test("a database already in use is not overwritten without asking; its data can be used", { skip }, async () => {
  const refused = await s.call("POST", "/system/database/switch", { to: "postgres", data: "copy" });
  assert.deepEqual([refused.status, refused.json.details?.occupied], [409, true]);
  // Somebody else's table, with a key to one of ours, and a view on it.
  const db = await openDatabase(address);
  await db.exec(`CREATE TABLE shop (id INT PRIMARY KEY, tag_id BIGINT REFERENCES tag(id)); INSERT INTO shop VALUES (1, 1); CREATE VIEW tag_names AS SELECT name FROM tag`);
  await s.ok("POST", "/api/tag", { name: "only in SQLite" });
  await move({ to: "postgres", data: "copy", replace: true });
  assert.equal((await db.getOne<{ n: number }>(`SELECT COUNT(*) AS n FROM shop`))!.n, 1);
  assert.equal((await db.getOne<{ n: number }>(`SELECT COUNT(*) AS n FROM tag_names`))!.n, 4);
  await assert.rejects(db.run(`INSERT INTO shop VALUES (2, 999)`), "the key is back");
  await db.close();

  await s.ok("POST", "/api/tag", { name: "only in PostgreSQL" });
  await move({ to: "sqlite", data: "keep" });
  const names = async () => (await s.ok("POST", "/api/tag/query", { orderBy: { id: "asc" } })).data.map((t: any) => t.name);
  assert.deepEqual(await names(), ["sea", "Sky", "new", "only in SQLite"]);
  await move({ to: "postgres", data: "keep" });
  assert.equal((await names()).at(-1), "only in PostgreSQL");
});

test("a backup made on PostgreSQL goes back in SQLite", { skip }, async () => {
  const count = async () => (await s.ok("POST", "/api/tag/query", { count: true })).meta.total;
  const before = await count();
  const { name } = await s.ok("POST", "/system/backups", { content: "db" });
  await s.ok("POST", "/api/tag", { name: "after the backup" });
  // The list of the backups goes along.
  await move({ to: "sqlite", data: "copy" });
  assert.equal(await count(), before + 1);
  await s.ok("POST", `/system/backups/${name}/restore`, {});
  assert.deepEqual([await active(), await count()], ["sqlite", before]);
  await move({ to: "postgres", data: "copy", replace: true });
  assert.equal(await count(), before);
});

test("a connection that does not work changes nothing", { skip }, async () => {
  await move({ to: "sqlite", data: "keep" });
  await s.ok("PUT", "/system/database", { driver: "postgres", mode: "url", url: "postgres://nobody@127.0.0.1:1/none" });
  const r = await s.call("POST", "/system/database/switch", { to: "postgres", data: "copy" });
  assert.equal(r.status, 502, JSON.stringify(r.json));
  assert.equal(await active(), "sqlite");
  await s.ok("POST", "/api/tag", { name: "still writing" });
});
