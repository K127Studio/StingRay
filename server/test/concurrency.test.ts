// Requests at the same moment: what may happen once happens once.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "./harness.js";

let s: Awaited<ReturnType<typeof startServer>>;
before(async () => void (s = await startServer("concurrency", {})));
after(async () => void (await s?.stop()));

const together = <T>(n: number, fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
const model = (name: string, fields: any[], extra: object = {}) => s.ok("PUT", `/system/models/${name}`, { model: { name, fields, ...extra } });
const text = (name: string, extra: object = {}) => ({ name, type: "string", ...extra });

test("a singleton stays one record", async () => {
  await model("home", [text("title")], { singleton: true });
  const made = await together(8, (i) => s.call("POST", "/api/home", { title: `t${i}` }));
  assert.equal(made.filter((r) => r.status < 300).length, 1, made.map((r) => r.status).join(" "));
  assert.equal((await s.ok("POST", "/api/home/query", { count: true })).meta.total, 1);
});

test("a refresh token works once", async () => {
  const { refreshToken } = await s.ok("POST", "/auth/login", s.admin);
  const answers = await together(6, () => s.call("POST", "/auth/refresh", { refreshToken }, ""));
  assert.equal(answers.filter((r) => r.status === 200).length, 1, answers.map((r) => r.status).join(" "));
});

test("a unique value is taken once, and the others hear why", async () => {
  await model("person", [text("email", { unique: true })]);
  const made = await together(8, () => s.call("POST", "/api/person", { email: "ada@site.test" }));
  assert.deepEqual(made.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409, 409, 409]);
});

test("many writes at once are all kept, with their history", async () => {
  await model("counter", [text("title"), { name: "n", type: "integer" }], { revisions: true, search: { enabled: true, fields: ["title"] } });
  const { id } = (await s.ok("POST", "/api/counter", { title: "x", n: 0 })).data;
  await together(20, (i) => s.ok("PATCH", `/api/counter/${id}`, { n: i + 1, title: `word${i}` }));
  const { title } = (await s.ok("GET", `/api/counter/${id}`)).data;
  // The search holds the words of the write that came last.
  const found = await together(20, async (i) => ((await s.ok("POST", "/api/counter/query", { search: `word${i}` })).data.some((r: any) => r.title !== title) ? 1 : 0));
  assert.deepEqual(found, Array(20).fill(0));
  assert.equal((await s.ok("POST", "/api/counter/query", { search: title })).data.length, 1);
  await together(20, (i) => s.ok("POST", "/api/counter", { title: `many ${i}`, n: i }));
  assert.equal((await s.ok("POST", "/api/counter/query", { search: "many", count: true })).meta.total, 20);
});

test("two people changing the schema at once both get their model", async () => {
  await together(4, (i) => model(`kind${i}`, [text("name")]));
  const { models } = await s.ok("GET", "/system/models");
  assert.equal(models.filter((m: any) => /^kind\d$/.test(m.name)).length, 4);
});
