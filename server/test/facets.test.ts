// Filters kept in memory as sets give the answers of the database; and how many records have each value.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { onPostgres, openDatabase } from "./db.js";
import { Bitmap } from "../src/core/bitmap.js";
import { startServer } from "./harness.js";

let s: Awaited<ReturnType<typeof startServer>>;
const ITEMS = 12_000;
const wait = (ms: number) => new Promise((next) => setTimeout(next, ms));
const ask = (body: object, as?: string) => s.ok("POST", "/api/item/query", { limit: 7, count: true, ...body }, as) as Promise<any>;
/** What the answer says, without how it was found. */
const told = (r: any) => ({ ids: r.data.map((d: any) => d.id), total: r.meta.total, more: r.meta.hasMore, facets: r.meta.facets });

/** The answer worked out here from every record. */
let all: any[] = [];
const byHand = (keep: (r: any) => boolean, order: (a: any, b: any) => number, facets: string[]) => {
  const found = all.filter(keep).sort(order);
  const counts = (name: string) => {
    const n = new Map<any, number>();
    for (const r of found) for (const v of name === "labels" ? r.labels : [name === "owner" ? r.owner_id : r[name]]) if (v !== null) n.set(v, (n.get(v) ?? 0) + 1);
    return [...n].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : 1)).slice(0, 100);
  };
  return { ids: found.slice(0, 7).map((r) => r.id), total: found.length, more: found.length > 7, facets: Object.fromEntries(facets.map((f) => [f, counts(f)])) };
};

before(async () => {
  s = await startServer("facets", {});
  const model = (name: string, fields: object[], extra = {}) => s.ok("PUT", `/system/models/${name}`, { model: { name, fields, ...extra } });
  await model("owner", [{ name: "name", type: "string" }]);
  await model("label", [{ name: "name", type: "string" }]);
  await model("item", [{ name: "kind", type: "string" }, { name: "open", type: "boolean" }, { name: "price", type: "integer" }, { name: "notes", type: "json" }], {
    softDelete: true,
    pagination: { countTotal: "onRequest" },
    relations: [{ name: "owner", type: "belongsTo", target: "owner" }, { name: "labels", type: "manyToMany", target: "label" }],
  });
  await s.ok("POST", "/api/owner/bulkCreate", { items: Array.from({ length: 9 }, (_, i) => ({ name: `o${i + 1}` })) });
  await s.ok("POST", "/api/label/bulkCreate", { items: Array.from({ length: 30 }, (_, i) => ({ name: `l${i + 1}` })) });
  all = Array.from({ length: ITEMS }, (_, k) => {
    const i = k + 1;
    return { id: i, kind: i % 17 ? ["a", "B", "b", "c"][i % 4] : null, open: i % 3 === 0, price: (i * 7919) % 997, owner_id: i % 10 || null, labels: [...new Set([1 + (i % 30), 1 + ((i * 7) % 30), 1 + ((i >> 3) % 30)])].sort((a, b) => a - b) };
  });
  for (let i = 0; i < ITEMS; i += 500) await s.ok("POST", "/api/item/bulkCreate", { items: all.slice(i, i + 500).map(({ id, ...r }) => r) });
});
after(() => s?.stop());

const byPrice = (a: any, b: any) => b.price - a.price || b.id - a.id;
const QUESTIONS: [object, (r: any) => boolean][] = [
  [{ labels: { id: 3 } }, (r) => r.labels.includes(3)],
  [{ _and: [{ labels: { id: 3 } }, { labels: { name: "l10" } }] }, (r) => r.labels.includes(3) && r.labels.includes(10)],
  [{ _or: [{ labels: { id: 5 } }, { kind: "a", open: true }], price: { _lt: 500 } }, (r) => (r.labels.includes(5) || (r.kind === "a" && r.open)) && r.price < 500],
  [{ _not: { kind: "b" }, owner: { name: { _in: ["o1", "o2"] } } }, (r) => r.kind !== null && r.kind !== "b" && [1, 2].includes(r.owner_id)],
  [{ labels: { _none: { id: 4 } } }, (r) => !r.labels.includes(4)],
  [{ labels: { id: 999 } }, () => false],
  [{}, () => true],
];
const FACETS = ["kind", "open", "labels", "owner"];
const body = (where: object) => ({ where, orderBy: { price: "desc" }, facets: FACETS });
async function check(when: string) {
  for (const [where, keep] of QUESTIONS) assert.deepEqual(told(await ask(body(where))), byHand(keep, byPrice, FACETS), `${when}: ${JSON.stringify(where)}`);
}

test("counts and pages are right, from the database and then from memory", async () => {
  await check("at first");
  // Quiet for a while, asked again: now the sets are made, and the next answers come from them.
  for (let round = 0; round < 6; round++) {
    await wait(700);
    await check(`round ${round}`);
  }
  const { filters } = await s.ok("GET", "/system/cache");
  // PostgreSQL crosses them well by itself.
  if (onPostgres) assert.equal(filters.answers, 0);
  else assert.ok(filters.answers > 0 && filters.bytes > 0, JSON.stringify(filters));
});

test("a write is seen at once, whoever makes it", async () => {
  const change = (i: number, data: object) => Object.assign(all[i - 1], data);
  await s.ok("PATCH", "/api/item/30", { kind: "c", labels: [3, 10], price: 996 });
  change(30, { kind: "c", labels: [3, 10], price: 996 });
  await check("after a change");
  await s.ok("DELETE", "/api/item/31");
  const deleted = all.splice(30, 1);
  assert.equal(deleted[0].id, 31);
  await check("after a deletion");
  await wait(1500);
  await check("quiet");
  await wait(1500);
  await check("quiet again");
  const other = await openDatabase(s.database);
  try {
    await other.run(`UPDATE item SET kind = 'a', price = 995 WHERE id = ?`, [40]);
    Object.assign(all.find((r) => r.id === 40)!, { kind: "a", price: 995 });
    await check("written by another program");
  } finally {
    await other.close();
  }
});

test("answers stay right while others write", async () => {
  let writing = true;
  const writer = (async () => {
    for (let i = 0; i < 60; i++) {
      await s.ok("PATCH", `/api/item/${100 + i}`, { labels: [3, 10] });
      await wait(i % 20 === 19 ? 1300 : 5);
    }
    writing = false;
  })();
  let last = 0;
  while (writing) {
    const r = await ask({ where: { _and: [{ labels: { id: 3 } }, { labels: { id: 10 } }] }, orderBy: { price: "desc" }, include: { labels: true }, facets: ["labels"] });
    for (const item of r.data) assert.ok([3, 10].every((id) => item.labels.some((l: any) => l.id === id)));
    assert.ok(r.meta.total >= last, "nothing that was seen goes away");
    // Total and facets may be asked separately: a write may come between them, never take anything away.
    const counted = r.meta.facets.labels.find((f: any) => f.value === 3).count;
    assert.ok(counted >= last && Math.abs(counted - r.meta.total) <= 5, `${counted} and ${r.meta.total}`);
    last = r.meta.total;
  }
  await writer;
});

test("what cannot be counted or read is refused", async () => {
  await assert.rejects(ask({ facets: ["notes"] }), /cannot be counted/);
  await assert.rejects(ask({ facets: ["nothing"] }), /Unknown field/);
  await assert.rejects(ask({ facets: "kind" }), /list of names/);
  assert.equal((await s.call("POST", "/api/item/query", { facets: ["kind"] }, "")).status >= 400, true);
});

test("sets cross like lists of numbers", () => {
  let seed = 11;
  const upTo = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 60; round++) {
    const list = () => Array.from({ length: [0, 3, 900, 30_000][upTo(4)] }, () => upTo([50, 70_000, 400_000][upTo(3)]) + (upTo(9) ? 0 : 4_000_000_000));
    const [a, b] = [new Set(list()), new Set(list())];
    const [x, y] = [Bitmap.from(Uint32Array.from(a)), Bitmap.from(Uint32Array.from(b))];
    const numbers = (m: Bitmap) => {
      const out: number[] = [];
      m.forEach((n) => out.push(n));
      return out;
    };
    const sorted = (i: Iterable<number>) => [...new Set(i)].sort((p, r) => p - r);
    const both = [...a].filter((n) => b.has(n));
    assert.deepEqual(numbers(x), sorted(a));
    assert.deepEqual(numbers(x.and(y)), sorted(both));
    assert.deepEqual(numbers(x.or(y)), sorted([...a, ...b]));
    assert.deepEqual([x.size, x.and(y).size, x.or(y).size, x.shares(y)], [a.size, both.length, new Set([...a, ...b]).size, both.length]);
    for (const n of [...b].slice(0, 50)) assert.equal(x.has(n), a.has(n));
  }
});
