// What gets into the cache, and answers built once for several callers.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Seen } from "../src/core/bloom.js";
import { startServer } from "./harness.js";

let s: Awaited<ReturnType<typeof startServer>>;
const ask = (body: object) => s.ok("POST", "/api/thing/query", body) as Promise<any>;
before(async () => {
  s = await startServer("cacheentry", {});
  await s.ok("PUT", "/system/models/thing", { model: { name: "thing", fields: [{ name: "name", type: "string" }], cache: { enabled: true, ttl: 3600 } } });
  await s.ok("POST", "/api/thing/bulkCreate", { items: Array.from({ length: 30 }, (_, i) => ({ name: `t${i}` })) });
});
after(() => s?.stop());

test("an answer is kept from the second time it is asked for", async () => {
  const states = [];
  for (let i = 0; i < 4; i++) states.push((await ask({ where: { name: "t3" } })).meta.cached);
  assert.deepEqual(states, [false, false, true, true]);
  // After a write it is known already: kept at once.
  await s.ok("POST", "/api/thing", { name: "new" });
  assert.equal((await ask({ where: { name: "t3" } })).meta.cached, false);
  assert.equal((await ask({ where: { name: "t3" } })).meta.cached, true);
});

test("the same question at the same moment gives everybody the whole answer, and who asks after a write sees it", async () => {
  for (let round = 0; round < 20; round++) {
    const name = `round ${round}`;
    const body = { where: { name }, limit: 5 };
    const before = Array.from({ length: 10 }, () => ask(body));
    const { data } = await s.ok("POST", "/api/thing", { name });
    const after = await Promise.all(Array.from({ length: 10 }, () => ask(body)));
    for (const r of after) assert.deepEqual(r.data.map((d: any) => d.id), [data.id]);
    await Promise.all(before);
  }
  const all = await Promise.all(Array.from({ length: 20 }, () => ask({ limit: 30, orderBy: { id: "asc" } })));
  for (const r of all) assert.deepEqual(r.data, all[0].data);
});

test("what was seen is always found, what was not hardly ever", () => {
  const seen = new Seen();
  const hash = (n: number | string) => createHash("sha256").update(String(n)).digest("hex");
  let wrong = 0;
  for (let i = 0; i < 60_000; i++) if (seen.add(hash(i))) wrong++;
  assert.ok(wrong < 300, `${wrong} of 60000`);
  for (let i = 0; i < 60_000; i += 7) assert.ok(seen.add(hash(i)));
});
