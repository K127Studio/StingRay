// Filters through a link table: the same answer whether few records have the link, none, or more than a thousand.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./harness.js";

let s: Awaited<ReturnType<typeof startServer>>;
const ask = async (where: object, extra: object = {}) => (await s.ok("POST", "/api/product/query", { where, orderBy: { id: "desc" }, limit: 5, count: true, ...extra })) as any;
const model = (name: string, extra: object = {}, fields: object[] = []) => s.ok("PUT", `/system/models/${name}`, { model: { name, fields: [{ name: "name", type: "string" }, ...fields], ...extra } });
const add = async (name: string, items: object[]) => (await s.ok("POST", `/api/${name}/bulkCreate`, { items })) as any;

before(async () => {
  s = await startServer("linkfilter", {});
  await model("shelf");
  await model("collection", { relations: [{ name: "shelves", type: "manyToMany", target: "shelf" }] });
  await model("product", { relations: [{ name: "collections", type: "manyToMany", target: "collection" }], pagination: { countTotal: "onRequest" } }, [{ name: "price", type: "integer" }]);
  await s.ok("POST", "/api/shelf", { name: "window" });
  // 1 has every product, 2 has three of them, 3 none.
  for (const [name, shelves] of [["all", []], ["three", [1]], ["empty", []]] as const) await s.ok("POST", "/api/collection", { name, shelves });
  for (let from = 0; from < 1200; from += 400)
    await add("product", Array.from({ length: 400 }, (_, i) => ({ name: `p${from + i + 1}`, price: (from + i + 1) % 10, collections: [10, 20, 30].includes(from + i + 1) ? [1, 2] : [1] })));
});
after(() => s?.stop());

test("few, none and many linked records", async () => {
  const cases: [object, number, string][] = [
    [{ collections: { id: 1 } }, 1200, "p1200 p1199 p1198 p1197 p1196"],
    [{ collections: { id: 2 } }, 3, "p30 p20 p10"],
    [{ collections: { id: 3 } }, 0, ""],
    [{ collections: { id: 99 } }, 0, ""],
    [{ collections: { name: "three" } }, 3, "p30 p20 p10"],
    [{ collections: { name: { _contains: "hre" } } }, 3, "p30 p20 p10"],
    [{ collections: { id: { _in: [1, 2] } } }, 1200, "p1200 p1199 p1198 p1197 p1196"],
    [{ collections: { shelves: { name: "window" } } }, 3, "p30 p20 p10"],
    [{ collections: { _none: { id: 2 } } }, 1197, "p1200 p1199 p1198 p1197 p1196"],
    [{ collections: { _none: { id: 1 } } }, 0, ""],
  ];
  // Twice: the second time it is already known which ones are many.
  for (let round = 0; round < 2; round++)
    for (const [where, total, names] of cases) {
      const r = await ask(where);
      assert.deepEqual([r.meta.total, r.data.map((p: any) => p.name).join(" ")], [total, names], JSON.stringify(where));
    }
});

test("together with other conditions, values in their places", async () => {
  const names = async (where: object, extra?: object) => (await ask(where, extra)).data.map((p: any) => p.name).join(" ");
  assert.equal(await names({ price: 0, collections: { id: 2 }, name: { _neq: "p20" } }), "p30 p10");
  assert.equal(await names({ name: { _neq: "p1200" }, collections: { id: 1 }, price: { _lt: 1 } }), "p1190 p1180 p1170 p1160 p1150");
  assert.equal(await names({ _or: [{ collections: { id: 2 } }, { name: "p7" }, { collections: { id: 3 } }] }), "p30 p20 p10 p7");
  assert.equal(await names({ _not: { collections: { id: 2 } }, id: { _lte: 31 } }), "p31 p29 p28 p27 p26");
  assert.equal(await names({ _and: [{ collections: { id: 1 } }, { collections: { id: 2 } }] }), "p30 p20 p10");
  assert.equal(await names({ collections: { id: 2 } }, { limit: 1, offset: 1 }), "p20");
});

test("a link made or removed counts at once", async () => {
  const total = async (id: number) => (await ask({ collections: { id } })).meta.total;
  assert.equal(await total(3), 0);
  await s.ok("PATCH", "/api/product/5", { collections: [1, 3] });
  assert.equal(await total(3), 1);
  await s.ok("PATCH", "/api/product/5", { collections: [] });
  assert.deepEqual([await total(3), await total(1)], [0, 1199], "also in the collection known to be large");
});

test("a write answers with the record as it is now in the database", async () => {
  const made = (await s.ok("POST", "/api/product", { name: "new", price: 4, collections: [2] })) as any;
  const id = (made.data ?? made).id;
  assert.ok(Number.isInteger(id));
  const changed = (await s.ok("PATCH", `/api/product/${id}`, { price: 6 })) as any;
  assert.deepEqual([(changed.data ?? changed).name, (changed.data ?? changed).price], ["new", 6]);
  const links = (await s.ok("PATCH", `/api/product/${id}`, { collections: [3] })) as any;
  assert.equal((links.data ?? links).price, 6, "only its links change");
  assert.deepEqual((await ask({ collections: { id: 3 } })).data.map((p: any) => p.id), [id]);
  await assert.rejects(s.ok("PATCH", "/api/product/999999", { price: 1 }), /404/);
});
