// Related records loaded with "include" (REST) and nested fields (GraphQL): how many, which, in what order.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { startServer } from "./harness.js";

let s: Awaited<ReturnType<typeof startServer>>;
const text = (name: string) => ({ name, type: "string" });
const model = (name: string, fields: any[], extra: object = {}) => s.ok("PUT", `/system/models/${name}`, { model: { name, fields, ...extra } });
const ask = async (name: string, query: object, as?: string) => (await s.ok("POST", `/api/${name}/query`, { orderBy: { id: "asc" }, ...query }, as)) as any;
const titles = (list: any[]) => list.map((x) => x.title ?? x.name).join(" ");

before(async () => {
  s = await startServer("includes", {});
  await model("writer", [text("name")]);
  await model("label", [text("name")]);
  await model("book", [text("title"), { name: "stars", type: "integer" }], {
    softDelete: true,
    drafts: true,
    relations: [
      { name: "writer", type: "belongsTo", target: "writer" },
      { name: "labels", type: "manyToMany", target: "label" },
    ],
  });
  await model("writer", [text("name")], {
    relations: [
      { name: "books", type: "hasMany", target: "book", foreignKey: "writer_id" },
      { name: "first", type: "hasOne", target: "book", foreignKey: "writer_id" },
    ],
  });
  for (const name of ["Ada", "Bea", "Cleo"]) await s.ok("POST", "/api/writer", { name });
  for (const name of ["x", "y", "z"]) await s.ok("POST", "/api/label", { name });
  // Ada has a1..a6, Bea b1 and b2, Cleo nothing. Stars go the other way round. Every book has the labels z, x (and y for a2).
  for (const [writer_id, letter, n] of [[1, "a", 6], [2, "b", 2]] as const)
    for (let i = 1; i <= n; i++) {
      const book = await s.ok("POST", "/api/book", { title: `${letter}${i}`, stars: 10 - i, writer_id, labels: letter + i === "a2" ? [3, 1, 2] : [3, 1], _status: "published" });
      assert.ok((book as any).data?.id ?? (book as any).id);
    }
});
after(() => s?.stop());

test("each parent gets its own first records, in the order asked", async () => {
  let r = await ask("writer", { include: { books: { limit: 2, orderBy: { title: "asc" } } } });
  assert.deepEqual(r.data.map((w: any) => titles(w.books)), ["a1 a2", "b1 b2", ""]);
  assert.deepEqual(r.meta.truncatedIncludes, ["books"]);
  r = await ask("writer", { include: { books: { limit: 2, offset: 1, orderBy: { stars: "asc" } } } });
  assert.deepEqual(r.data.map((w: any) => titles(w.books)), ["a5 a4", "b1", ""]);
  r = await ask("writer", { include: { books: { limit: 6 } } });
  assert.deepEqual(r.data.map((w: any) => w.books.length), [6, 2, 0]);
  assert.equal(r.meta.truncatedIncludes, undefined, "exactly as many as asked is not cut");
  r = await ask("writer", { include: { books: { limit: 1, offset: 5 } } });
  assert.equal(r.meta.truncatedIncludes, undefined);
});

test("filters, one related record, and only the fields asked", async () => {
  let r = await ask("writer", { include: { books: { where: { stars: { _lt: 7 } }, limit: 2, orderBy: { title: "asc" }, select: ["title"] }, first: { orderBy: { stars: "asc" } } } });
  assert.deepEqual(r.data.map((w: any) => titles(w.books)), ["a4 a5", "", ""]);
  assert.deepEqual(r.data.map((w: any) => w.first?.title ?? null), ["a6", "b2", null]);
  assert.equal("stars" in r.data[0].books[0], false);
  r = await ask("writer", { include: { books: { where: { labels: { name: "y" } } } } });
  assert.deepEqual(r.data.map((w: any) => titles(w.books)), ["a2", "", ""]);
});

test("many to many: limit, offset and order for each record", async () => {
  const of = async (labels: object | true) => (await ask("book", { where: { title: { _in: ["a1", "a2"] } }, include: { labels } })) as any;
  assert.deepEqual((await of(true)).data.map((b: any) => titles(b.labels)), ["x z", "x y z"]);
  let r = await of({ limit: 2, orderBy: { name: "desc" } });
  assert.deepEqual(r.data.map((b: any) => titles(b.labels)), ["z x", "z y"]);
  assert.deepEqual(r.meta.truncatedIncludes, ["labels"]);
  r = await of({ offset: 1, where: { name: { _neq: "z" } } });
  assert.deepEqual(r.data.map((b: any) => titles(b.labels)), ["", "y"]);
});

test("relations inside relations, each with its limit", async () => {
  const r = await ask("writer", { include: { books: { limit: 2, orderBy: { title: "asc" }, include: { labels: { limit: 1, orderBy: { name: "desc" } }, writer: { select: ["name"] } } } } });
  assert.deepEqual(r.data[0].books.map((b: any) => [b.title, titles(b.labels), b.writer.name]), [["a1", "z", "Ada"], ["a2", "z", "Ada"]]);
  assert.deepEqual(r.meta.truncatedIncludes.sort(), ["books", "books.labels"]);
});

test("the trash and drafts do not take a place", async () => {
  const [a1, a2] = (await ask("book", { where: { title: { _in: ["a1", "a2"] } } })).data;
  await s.ok("DELETE", `/api/book/${a1.id}`);
  let r = await ask("writer", { include: { books: { limit: 2, orderBy: { title: "asc" } } } });
  assert.equal(titles(r.data[0].books), "a2 a3");
  await s.ok("POST", `/system/trash/book/${a1.id}/restore`);
  r = await ask("writer", { include: { books: { limit: 2, orderBy: { title: "asc" } } } });
  assert.equal(titles(r.data[0].books), "a1 a2");
  assert.ok(a2);
});

test("GraphQL answers the same", async () => {
  const query = `{ writer(orderBy: { id: "asc" }) { name books(limit: 2, offset: 1, orderBy: { stars: "asc" }) { title labels(limit: 1, orderBy: { name: "desc" }) { name } } first { title } } }`;
  const r = (await s.ok("POST", "/graphql", { query })) as any;
  assert.equal(r.errors, undefined, JSON.stringify(r.errors));
  const writers = r.data.writer;
  assert.deepEqual(writers.map((w: any) => [w.name, titles(w.books), w.first?.title ?? null]), [["Ada", "a5 a4", "a1"], ["Bea", "b1", "b1"], ["Cleo", "", null]]);
  assert.deepEqual(writers[0].books[0].labels, [{ name: "z" }]);
});

test("a table without an index on the relation gives the same answer", async () => {
  const db = new DatabaseSync(join(s.dir, "db.sqlite"));
  try {
    const query = { include: { books: { limit: 2, offset: 1, orderBy: { stars: "asc" } }, first: { orderBy: { stars: "asc" } } } };
    const before = await ask("writer", query);
    const on = db.prepare(`SELECT l.name FROM pragma_index_list('book') l JOIN pragma_index_info(l.name) i WHERE i.seqno = 0 AND i.name = 'writer_id'`).all() as any[];
    assert.ok(on.length);
    for (const { name } of on) db.exec(`DROP INDEX "${name}"`);
    assert.deepEqual((await ask("writer", query)).data, before.data);
  } finally {
    db.close();
  }
});
