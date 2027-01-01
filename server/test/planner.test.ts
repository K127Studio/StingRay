// Where a search starts from changes how long it takes, never what it finds.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { onPostgres, openDatabase } from "./db.js";
import { startServer } from "./harness.js";

let s: Awaited<ReturnType<typeof startServer>>;
const model = (name: string, extra: object = {}, fields: object[] = []) => s.ok("PUT", `/system/models/${name}`, { model: { name, fields: [{ name: "name", type: "string" }, ...fields], ...extra } });
const add = (name: string, items: object[]) => s.ok("POST", `/api/${name}/bulkCreate`, { items });
const ask = async (body: object) => (await s.ok("POST", "/api/item/query", { limit: 7, count: true, ...body })) as any;
const ITEMS = 2400;

before(async () => {
  s = await startServer("planner", {});
  await model("owner", { softDelete: true });
  await model("label");
  await model(
    "item",
    { pagination: { countTotal: "onRequest" }, relations: [{ name: "owner", type: "belongsTo", target: "owner" }, { name: "labels", type: "manyToMany", target: "label" }] },
    [{ name: "rank", type: "integer", index: true }, { name: "size", type: "integer" }],
  );
  await model("note", { relations: [{ name: "item", type: "belongsTo", target: "item" }] });
  await model("item", { pagination: { countTotal: "onRequest" }, relations: [{ name: "owner", type: "belongsTo", target: "owner" }, { name: "labels", type: "manyToMany", target: "label" }, { name: "notes", type: "hasMany", target: "note", foreignKey: "item_id" }] }, [{ name: "rank", type: "integer", index: true }, { name: "size", type: "integer" }]);
  await add("owner", Array.from({ length: 12 }, (_, i) => ({ name: `o${i + 1}` })));
  await add("label", Array.from({ length: 12 }, (_, i) => ({ name: `l${i + 1}` })));
  for (let from = 0; from < ITEMS; from += 400)
    await add("item", Array.from({ length: 400 }, (_, k) => {
      const i = from + k + 1;
      // Label 1: all. 2: a third. 3: the first 300. 4: three of them. The others: few or none. Some items have no owner.
      const labels = [1, ...(i % 3 ? [] : [2]), ...(i <= 300 ? [3] : []), ...([40, 50, 60].includes(i) ? [4, 5] : []), ...(i % 500 ? [] : [6])];
      return { name: `i${i}`, rank: (i * 37) % 101, size: (i * 7) % 50, owner_id: i % 11 === 0 ? null : i < 5 ? 12 : 1 + (i % 9), labels };
    }));
  await add("note", Array.from({ length: 40 }, (_, i) => ({ name: `n${i % 5}`, item_id: i % 8 === 0 ? null : 1 + ((i * 53) % ITEMS) })));
  await s.ok("DELETE", "/api/owner/9");
});
after(() => s?.stop());

/** The same numbers at each run. */
let seed = 7;
const upTo = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
const pick = <T>(list: T[]) => list[upTo(list.length)];

function filter(depth = 0): object {
  const leaf = [
    () => ({ labels: { id: 1 + upTo(13) } }),
    () => ({ labels: { name: `l${1 + upTo(13)}` } }),
    () => ({ labels: { id: { _in: [4, 6, 1 + upTo(12)] } } }),
    () => ({ labels: { _none: { id: 1 + upTo(6) } } }),
    () => ({ owner: { name: `o${1 + upTo(13)}` } }),
    () => ({ owner: { id: { _gte: 9 } } }),
    () => ({ notes: { name: `n${upTo(6)}` } }),
    () => ({ notes: { _some: { name: { _contains: "n" } } } }),
    () => ({ rank: { _lt: upTo(101) } }),
    () => ({ size: upTo(50) }),
  ];
  if (depth > 2 || upTo(5) < 2) return pick(leaf)();
  return pick<() => object>([
    () => ({ _and: [filter(depth + 1), filter(depth + 1)] }),
    () => ({ _or: [filter(depth + 1), filter(depth + 1)] }),
    () => ({ ...pick(leaf)(), ...pick(leaf)() }),
    () => ({ _not: filter(depth + 1) }),
  ])();
}

test("the same records, order and total wherever it starts", async () => {
  let found = 0;
  for (let i = 0; i < 300; i++) {
    const where = filter();
    const body = { orderBy: pick<object>([{ rank: "desc" }, { size: "asc" }, { id: "desc" }, { rank: "asc", size: "desc" }]), offset: pick([0, 0, 3]), count: upTo(2) === 0 };
    // Denied twice it asks for the same thing, but there is nothing to start from.
    const [a, b] = await Promise.all([ask({ ...body, where }), ask({ ...body, where: { _not: { _not: where } } })]);
    assert.deepEqual([a.data.map((r: any) => r.id), a.meta.total, a.meta.hasMore], [b.data.map((r: any) => r.id), b.meta.total, b.meta.hasMore], JSON.stringify({ where, body }));
    found += a.data.length;
  }
  assert.ok(found > 300, "most filters find something");
});

test("pages by cursor and related records, from the links too", async () => {
  const names: string[] = [];
  let cursor: string | null = null;
  do {
    const r: any = await ask({ where: { labels: { id: 3 } }, orderBy: { rank: "asc" }, limit: 40, cursor, include: { owner: true, labels: true, notes: true } });
    for (const item of r.data) {
      names.push(item.name);
      assert.ok(item.labels.some((l: any) => l.id === 3));
      assert.deepEqual(Object.keys(item).slice(-3), ["owner", "labels", "notes"], "in the order asked");
    }
    cursor = r.meta.nextCursor;
  } while (cursor);
  assert.equal(new Set(names).size, 300);
  assert.equal(names.length, 300);
});

test("a wrong relation is refused before anything is read", async () => {
  await assert.rejects(ask({ include: { owner: true, nothing: true } }), /Unknown relation/);
  await assert.rejects(ask({ where: { labels: { secret: 1 } } }), /secret/);
});

test("a query asked many times still answers after the table changes from outside", async () => {
  const names = async () => (await ask({ where: { rank: { _lt: 3 } }, orderBy: { id: "asc" }, limit: 2 })).data.map((r: any) => String(r.size)).join(" ");
  const before = await names();
  for (let i = 0; i < 12; i++) await names();
  if (onPostgres) {
    const other = await openDatabase(s.database);
    try {
      await other.exec(`ALTER TABLE item ALTER COLUMN size TYPE TEXT`);
      for (let i = 0; i < 12; i++) assert.equal(await names(), before);
      await other.exec(`ALTER TABLE item ALTER COLUMN size TYPE BIGINT USING CAST(size AS BIGINT)`);
    } finally {
      await other.close();
    }
  }
  for (let i = 0; i < 12; i++) assert.equal(await names(), before);
});
