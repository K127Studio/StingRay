// Changing a model that has records: types, rules, keys. The same on both databases.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { onPostgres } from "./db.js";
import { startServer } from "./harness.js";

let s: Awaited<ReturnType<typeof startServer>>;
before(async () => void (s = await startServer("schemachange", {})));
after(async () => void (await s?.stop()));

const put = (name: string, fields: any[], extra: object = {}) => s.call("PUT", `/system/models/${name}`, { model: { name, fields, ...extra } });
const save = async (...args: Parameters<typeof put>) => {
  const r = await put(...args);
  assert.ok(r.status < 300, JSON.stringify(r.json));
};
const all = async (name: string) => (await s.ok("POST", `/api/${name}/query`, { orderBy: { id: "asc" } })).data as any[];

test("a field changes type and keeps its values", async () => {
  await save("item", [{ name: "code", type: "string" }, { name: "n", type: "integer" }]);
  await s.ok("POST", "/api/item", { code: "12", n: 7 });
  await s.ok("POST", "/api/item", { code: null, n: null });
  await save("item", [{ name: "code", type: "integer" }, { name: "n", type: "string" }]);
  assert.deepEqual((await all("item")).map((r) => [r.code, r.n]), [[12, "7"], [null, null]]);
  await save("item", [{ name: "code", type: "float" }, { name: "n", type: "string", unique: true }]);
  assert.deepEqual((await all("item")).map((r) => r.code), [12, null]);
  assert.equal((await s.call("POST", "/api/item", { n: "7" })).status, 409);
});

test("rules come and go; one that the records break changes nothing", async () => {
  const kind = (values: string[]) => ({ name: "kind", type: "enum", enumValues: values });
  await save("rule", [{ name: "a", type: "string" }, kind(["x", "y"])]);
  await s.ok("POST", "/api/rule", { a: "same", kind: "x" });
  await s.ok("POST", "/api/rule", { a: "same", kind: "y" });
  assert.equal((await put("rule", [{ name: "a", type: "string", unique: true }, kind(["x", "y"])])).status, 409);
  await s.ok("POST", "/api/rule", { a: "same", kind: "x" });
  await save("rule", [{ name: "a", type: "string", required: true, default: "none" }, kind(["x", "y", "z"])]);
  await s.ok("POST", "/api/rule", { a: "b", kind: "z" });
  assert.equal((await all("rule")).length, 4);
});

test("a relation is added, required, and taken away", async () => {
  await save("owner", [{ name: "name", type: "string" }]);
  const { id } = (await s.ok("POST", "/api/owner", { name: "Ada" })).data;
  await save("pet", [{ name: "name", type: "string" }]);
  await s.ok("POST", "/api/pet", { name: "Rex" });
  const relation = { name: "owner", type: "belongsTo", target: "owner" };
  await save("pet", [{ name: "name", type: "string" }], { relations: [{ ...relation, onDelete: "CASCADE" }] });
  await s.ok("PATCH", "/api/pet/1", { owner_id: id });
  assert.ok((await s.call("PATCH", "/api/pet/1", { owner_id: 999 })).status >= 400);
  await save("pet", [{ name: "name", type: "string" }], { relations: [{ ...relation, onDelete: "SET NULL" }] });
  await s.ok("DELETE", `/api/owner/${id}`);
  assert.deepEqual((await all("pet")).map((p) => p.owner_id), [null]);
  await save("pet", [{ name: "name", type: "string" }]);
  assert.ok(!("owner_id" in (await all("pet"))[0]));
});

test("a name too long for the database is refused, not cut", async () => {
  // 63 bytes is as long as PostgreSQL goes; the index names made of them go beyond.
  const long = "a_very_long_name_that_goes_on_and_on_up_to_the_very_last_bit_";
  await save("long", [{ name: `${long}1`, type: "string", index: true, unique: true }, { name: `${long}2`, type: "string", index: true, textIndex: true }]);
  await s.ok("POST", "/api/long", { [`${long}1`]: "one", [`${long}2`]: "two words" });
  const { data } = await s.ok("POST", "/api/long/query", { where: { [`${long}2`]: { _contains: "wor" } } });
  assert.equal((await put("longer", [{ name: "x".repeat(64), type: "string" }])).status, onPostgres ? 400 : 200);
  assert.deepEqual([data[0][`${long}1`], data[0][`${long}2`]], ["one", "two words"]);
});
