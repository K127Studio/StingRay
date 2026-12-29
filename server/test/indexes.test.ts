// Indexes chosen in the schema: created, renamed, dropped and rebuilt with the table, on a real server.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { startServer } from "./harness.js";

let s: Awaited<ReturnType<typeof startServer>>;
let db: DatabaseSync;
before(async () => {
  s = await startServer("indexes", {});
  db = new DatabaseSync(join(s.dir, "db.sqlite"), { readOnly: true });
});
after(async () => {
  db?.close();
  await s?.stop();
});

const save = (name: string, fields: any[], extra: object = {}, opts: object = {}) => s.call("PUT", `/system/models/${name}`, { model: { name, fields, ...extra }, ...opts });
const saved = async (...args: Parameters<typeof save>) => {
  const r = await save(...args);
  assert.ok(r.status < 300, JSON.stringify(r.json));
  return r.json;
};
/** The indexes of a table that Stingray's own names start with "ix." or "ux.", as "name(columns)". */
const chosen = (table: string) =>
  db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND (name LIKE 'ix.%' OR name LIKE 'ux.%') ORDER BY name`)
    .all(table)
    .map((i: any) => `${i.name.slice(0, 2)}(${db.prepare(`SELECT name FROM pragma_index_info(?) ORDER BY seqno`).all(i.name).map((c: any) => c.name).join(",")})`)
    .sort();
const title = { name: "title", type: "string" };
const slug = { name: "slug", type: "string" };
const kind = { name: "kind", type: "string" };

test("a field, several fields and the default order get an index, and lose it", async () => {
  const first = await saved("post", [{ ...title, index: true }, slug, kind], {
    indexes: [{ fields: ["kind", "created_at"] }, { fields: ["kind", "slug"], unique: true }],
    pagination: { defaultOrder: { field: "updated_at", direction: "desc" } },
  });
  assert.ok(first.migration);
  assert.deepEqual(chosen("post"), ["ix(kind,created_at)", "ix(title)", "ix(updated_at)", "ux(kind,slug)"]);

  // Saving the same again changes nothing, and records nothing.
  const again = await saved("post", first.model.fields, { indexes: first.model.indexes, pagination: first.model.pagination });
  assert.equal(again.migration, null);

  const less = await saved("post", [title, slug, kind], { indexes: [{ fields: ["kind", "slug"], unique: true }] });
  assert.ok(less.migration, "dropping an index is a migration");
  assert.deepEqual(chosen("post"), ["ux(kind,slug)"]);
});

test("a unique index refuses the second record, and the change when records clash", async () => {
  await s.ok("POST", "/api/post", { title: "A", slug: "a", kind: "news" });
  await s.ok("POST", "/api/post", { title: "A", slug: "a", kind: "page" });
  assert.equal((await s.call("POST", "/api/post", { title: "B", slug: "a", kind: "news" })).status, 409);
  const r = await save("post", [title, slug, kind], { indexes: [{ fields: ["title"], unique: true }] });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.deepEqual(chosen("post"), ["ux(kind,slug)"], "nothing changed");
});

test("indexes follow renames and table rebuilds", async () => {
  await saved("page", [{ ...title, index: true }, slug]);
  // The two names swap: each index must end on the right column.
  await saved("page", [{ ...title, name: "heading", index: true }, { ...slug, name: "title" }], {}, { renames: { title: "heading", slug: "title" } });
  assert.deepEqual(chosen("page"), ["ix(heading)"]);
  await saved("page", [{ ...title, name: "heading", index: true, required: true }, title]);
  assert.deepEqual(chosen("page"), ["ix(heading)"], "still there after a rebuild");
  await saved("page", [{ ...title, name: "heading", index: true, required: true }, title], { table: "pages" });
  assert.deepEqual(chosen("pages"), ["ix(heading)"], "still there after renaming the table");
  await saved("page", [title], { table: "pages" });
  assert.deepEqual(chosen("pages"), []);
});

test("what cannot be indexed is refused, or ignored on a single field", async () => {
  assert.equal((await save("bad", [title], { indexes: [{ fields: ["nope"] }] })).status, 400);
  assert.equal((await save("bad", [title], { indexes: [{ fields: [] }] })).status, 400);
  assert.equal((await save("bad", [title], { indexes: [{ fields: ["title", "title"] }] })).status, 400);
  assert.equal((await save("bad", [{ name: "secret", type: "password" }], { indexes: [{ fields: ["secret"] }] })).status, 400);
  assert.equal((await save("bad", [title, { name: "up", type: "virtual", expression: "upper(title)" }], { indexes: [{ fields: ["up"] }] })).status, 400);
  const { model } = await saved("good", [{ name: "data", type: "json", index: true }, { name: "secret", type: "password", index: true }]);
  assert.deepEqual(model.fields.map((f: any) => f.index), [undefined, undefined]);
  assert.deepEqual(chosen("good"), []);
});

test("both sides of a many-to-many relation are indexed", async () => {
  await saved("tag", [title]);
  await saved("photo", [title], { relations: [{ name: "tags", type: "manyToMany", target: "tag" }] }, { inverse: true });
  const first = db.prepare(`SELECT ii.name AS col FROM pragma_index_list('photo_tag_links') il JOIN pragma_index_info(il.name) ii WHERE ii.seqno = 0`).all().map((r: any) => r.col).sort();
  assert.deepEqual(first, ["photo_id", "tag_id"]);
});

test("schema as code carries the indexes, and says what it would do", async () => {
  const schema = { models: [{ name: "event", fields: [title, kind], indexes: [{ fields: ["kind", "title"] }] }] };
  await s.ok("POST", "/system/schema/apply", { schema });
  assert.deepEqual(chosen("event"), ["ix(kind,title)"]);
  const before = (await s.ok("GET", "/system/migrations")).migrations.length;
  await s.ok("POST", "/system/schema/apply", { schema });
  assert.equal((await s.ok("GET", "/system/migrations")).migrations.length, before);
});

test("the trash and live records are still told apart", async () => {
  await saved("note", [{ ...title, index: true }], { softDelete: true, drafts: true });
  const { data } = await s.ok("POST", "/api/note", { title: "one", _status: "published" });
  await s.ok("POST", "/api/note", { title: "two", _status: "published" });
  await s.ok("DELETE", `/api/note/${data.id}`);
  const titles = async (query: object) => (await s.ok("POST", "/api/note/query", query)).data.map((r: any) => r.title);
  assert.deepEqual(await titles({ orderBy: { title: "asc" } }), ["two"]);
  assert.deepEqual(await titles({ onlyDeleted: true }), ["one"]);
});
