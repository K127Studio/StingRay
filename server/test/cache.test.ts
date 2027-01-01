// The query cache never answers with old data, however long it lasts, and API keys do not write to the
// database on every request. On a real server with a temporary database.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "./harness.js";
import { dropDatabase, newDatabase, onPostgres, openDatabase } from "./db.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "stingray-cache-"));
const database = newDatabase(dir);
const port = await freePort();
const B = `http://localhost:${port}`;
const admin = { email: "admin@cache.test", password: randomBytes(12).toString("hex") };
const MONTH = 30 * 24 * 60 * 60;
let child: ChildProcess;
let log = "";
let token = "";

async function call(method: string, path: string, body?: unknown, auth = token) {
  const headers: Record<string, string> = {};
  if (auth.startsWith("sr_")) headers["x-api-key"] = auth;
  else if (auth) headers.authorization = `Bearer ${auth}`;
  if (body !== undefined && !(body instanceof FormData)) headers["content-type"] = "application/json";
  const res = await fetch(B + path, { method, headers, body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const ok = async (method: string, path: string, body?: unknown, auth = token) => {
  const r = await call(method, path, body, auth);
  assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
  return r.json;
};
const add = async (model: string, data: object) => (await ok("POST", `/api/${model}`, data)).data.id as number;
const sql = (statement: string, model?: string) => ok("POST", "/custom/sql", { statement, model });
const saveModel = (name: string, fields: any[], relations: any[] = [], extra = {}) =>
  ok("PUT", `/system/models/${name}`, { model: { name, fields, relations, cache: { enabled: true, ttl: MONTH }, ...extra } });

/** An answer is kept from the second time it is asked for: the third finds it. Returns a function that asks again. */
async function cached(model: string, payload: object, auth = token) {
  const ask = () => ok("POST", `/api/${model}/query`, payload, auth);
  await ask();
  await ask();
  assert.equal((await ask()).meta.cached, true, "the answer is in the cache");
  return ask;
}

before(async () => {
  for (const d of ["media", "migrations", "extensions/endpoints"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(
    join(dir, "extensions", "endpoints", "test.mjs"),
    `const ttl = {};
    export default (router, { db, cache, query, SYSTEM_CTX }) => {
      router.post("/sql", async (c) => {
        const { statement, model } = await c.req.json();
        await db.run(statement);
        if (model) await cache.invalidateModel(model);
        return c.json({ ok: true });
      });
      // How long each model's answers are kept: the cache is wrapped to see it.
      const set = cache.set;
      cache.set = (key, value, seconds, tags) => {
        ttl[key.split(":")[1]] = seconds;
        return set(key, value, seconds, tags);
      };
      router.post("/ttl", (c) => c.json({ ttl }));
      router.post("/change", async (c) => {
        const { data } = await query(SYSTEM_CTX, "author", {});
        const names = data.map(({ id, name }) => ({ id, name }));
        for (const row of data) row.name = "changed";
        return c.json({ data: names });
      });
    };`,
  );
  child = spawn(process.execPath, ["--conditions=stingray-source", "--import", import.meta.resolve("tsx"), join(root, "server", "src", "index.ts")], {
    cwd: dir,
    env: {
      ...process.env,
      STINGRAY_PORT: String(port),
      STINGRAY_DB: database,
      STINGRAY_DATA_DIR: dir,
      STINGRAY_MEDIA_DIR: join(dir, "media"),
      STINGRAY_MIGRATIONS_DIR: join(dir, "migrations"),
      STINGRAY_EXTENSIONS_DIR: join(dir, "extensions"),
      STINGRAY_APP_REGISTRIES: "none",
      JWT_SECRET: randomBytes(32).toString("hex"),
      ADMIN_EMAIL: admin.email,
      ADMIN_PASSWORD: admin.password,
      PUBLIC_URL: B,
    },
  });
  child.stdout!.on("data", (d) => (log += d));
  child.stderr!.on("data", (d) => (log += d));
  for (const end = Date.now() + 30000; ; await new Promise((r) => setTimeout(r, 200))) {
    if ((await fetch(`${B}/health`).then((r) => r.status, () => 0)) === 200) break;
    if (Date.now() > end) throw new Error(log);
  }
  token = (await ok("POST", "/auth/login", admin, "")).accessToken;

  await saveModel("author", [{ name: "name", type: "string" }]);
  await saveModel("tag", [{ name: "name", type: "string" }]);
  await saveModel(
    "article",
    [{ name: "title", type: "string" }, { name: "status", type: "string" }, { name: "cover", type: "media" }],
    [{ name: "author", type: "belongsTo", target: "author" }, { name: "tags", type: "manyToMany", target: "tag" }],
  );
  await saveModel("comment", [{ name: "text", type: "string" }], [{ name: "article", type: "belongsTo", target: "article", required: true }]);
  await saveModel("reaction", [{ name: "kind", type: "string" }], [{ name: "comment", type: "belongsTo", target: "comment", required: true }]);
  await saveModel("note", [{ name: "text", type: "string" }], [{ name: "subject", type: "morphTo" }]);
  // The other side of the many-to-many.
  await saveModel("tag", [{ name: "name", type: "string" }], [{ name: "articles", type: "manyToMany", target: "article", through: "article_tag_links", foreignKey: "tag_id", otherKey: "article_id" }]);
});
after(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((r) => child.once("exit", r));
    child.kill();
    await exited;
  }
  await dropDatabase(database);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("a filter on a relation follows changes of the related records", async () => {
  const tag = await add("tag", { name: "reef" });
  const article = await add("article", { title: "Corals", status: "draft", tags: [tag] });
  const direct = await cached("tag", { where: { articles: { status: "live" } } });
  const nested = await cached("tag", { where: { _or: [{ name: "none" }, { _not: { articles: { _none: { status: "live" } } } }] } });
  await ok("PATCH", `/api/article/${article}`, { status: "live" });
  assert.deepEqual((await direct()).data.map((t: any) => t.id), [tag]);
  assert.deepEqual((await nested()).data.map((t: any) => t.id), [tag]);
});

test("a filter inside an include follows changes of the model it filters on", async () => {
  const author = await add("author", { name: "Ines" });
  const article = await add("article", { title: "Kelp", author_id: author });
  const comment = await add("comment", { text: "old", article_id: article });
  const reaction = await add("reaction", { kind: "like", comment_id: comment });
  const ask = await cached("reaction", { where: { id: reaction }, include: { comment: { where: { article: { author: { name: "Ines" } } } } } });
  await ok("PATCH", `/api/author/${author}`, { name: "Marta" });
  assert.equal((await ask()).data[0].comment, null);
});

test("a role's row filter on a relation follows changes of the related records", async () => {
  const author = await add("author", { name: "public" });
  await add("article", { title: "For everyone", author_id: author });
  await ok("PUT", "/system/roles/public", { permissions: { article: { read: { filter: { author: { name: "public" } } } }, author: { read: true } } });
  const ask = await cached("article", {}, "");
  assert.equal((await ask()).data.length, 1);
  await ok("PATCH", `/api/author/${author}`, { name: "private" });
  assert.equal((await ask()).data.length, 0);
});

test("deleting a record refreshes the records the database empties or deletes with it", async () => {
  const author = await add("author", { name: "Gone" });
  const kept = await add("article", { title: "Orphan", author_id: author });
  const orphan = await cached("article", { where: { id: kept } });
  await ok("DELETE", `/api/author/${author}`);
  assert.equal((await orphan()).data[0].author_id, null);

  const article = await add("article", { title: "Deleted" });
  const comment = await add("comment", { text: "hi", article_id: article });
  await add("reaction", { kind: "like", comment_id: comment });
  const comments = await cached("comment", { where: { article_id: article } });
  const reactions = await cached("reaction", { where: { comment_id: comment } });
  await ok("POST", "/api/article/bulkDelete", { ids: [article] });
  assert.equal((await comments()).data.length, 0);
  assert.equal((await reactions()).data.length, 0);
});

test("purging from the trash refreshes the records deleted with it", async () => {
  await saveModel("album", [{ name: "name", type: "string" }], [], { softDelete: true });
  await saveModel("photo", [{ name: "name", type: "string" }], [{ name: "album", type: "belongsTo", target: "album", required: true }]);
  const album = await add("album", { name: "2026" });
  await add("photo", { name: "manta", album_id: album });
  await ok("DELETE", `/api/album/${album}`);
  const ask = await cached("photo", {});
  assert.equal((await ask()).data.length, 1);
  await ok("DELETE", `/system/trash/album/${album}`);
  assert.equal((await ask()).data.length, 0);
});

test("deleting a media file refreshes the records that used it", async () => {
  const form = new FormData();
  form.append("file", new File(["a manta ray"], "manta.txt", { type: "text/plain" }));
  const res = await ok("POST", "/system/media", form);
  const file = (Array.isArray(res) ? res : (res.data ?? res.files ?? [res]))[0];
  const id = await add("article", { title: "Covered", cover: file.id });
  const ask = await cached("article", { where: { id } });
  assert.equal((await ask()).data[0].cover, file.id);
  await ok("DELETE", `/system/media/${file.id}`);
  assert.equal((await ask()).data[0].cover, null);
});

test("a polymorphic relation open to every model follows its target", async () => {
  const author = await add("author", { name: "Before" });
  const note = await add("note", { text: "about", subject: { type: "author", id: author } });
  const ask = await cached("note", { where: { id: note }, include: { subject: true } });
  assert.equal((await ask()).data[0].subject.name, "Before");
  await ok("PATCH", `/api/author/${author}`, { name: "After" });
  assert.equal((await ask()).data[0].subject.name, "After");
});

test("a computed field that reads another table follows it", async () => {
  await saveModel("counter", [{ name: "name", type: "string" }, { name: "authors", type: "virtual", expression: "(SELECT COUNT(*) FROM author)" }]);
  await add("counter", { name: "all" });
  const ask = await cached("counter", {});
  const before = (await ask()).data[0].authors;
  await add("author", { name: "One more" });
  assert.equal((await ask()).data[0].authors, before + 1);
});

test("changes made by a trigger are followed", async () => {
  const key = onPostgres ? "BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY" : "INTEGER PRIMARY KEY";
  await sql(`CREATE TABLE band (id ${key}, name TEXT, songs INTEGER NOT NULL DEFAULT 0)`);
  await sql(`CREATE TABLE song (id ${key}, name TEXT, band_id ${onPostgres ? "BIGINT" : "INTEGER"} REFERENCES band(id))`);
  const count = "UPDATE band SET songs = songs + 1 WHERE id = NEW.band_id;";
  if (onPostgres) {
    await sql(`CREATE FUNCTION count_song() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${count} RETURN NEW; END $$`);
    await sql(`CREATE TRIGGER count_songs AFTER INSERT ON song FOR EACH ROW EXECUTE FUNCTION count_song()`);
  } else await sql(`CREATE TRIGGER count_songs AFTER INSERT ON song BEGIN ${count} END`);
  await ok("POST", "/system/introspect", { tables: ["band", "song"] });
  const { models } = await ok("GET", "/system/models");
  await ok("PUT", "/system/models/band", { model: { ...models.find((m: any) => m.name === "band"), cache: { enabled: true, ttl: MONTH } } });
  const band = await add("band", { name: "The Rays" });
  const ask = await cached("band", { where: { id: band } });
  await add("song", { name: "Tide", band_id: band });
  assert.equal((await ask()).data[0].songs, 1);
});

test("a join table that is also a model is followed both ways", async () => {
  await saveModel("person", [{ name: "name", type: "string" }]);
  await saveModel("film", [{ name: "name", type: "string" }]);
  await saveModel("credit", [{ name: "job", type: "string" }], [{ name: "film", type: "belongsTo", target: "film" }, { name: "person", type: "belongsTo", target: "person" }]);
  await saveModel("film", [{ name: "name", type: "string" }], [{ name: "people", type: "manyToMany", target: "person", through: "credit", foreignKey: "film_id", otherKey: "person_id" }]);
  const person = await add("person", { name: "Ada" });
  const film = await add("film", { name: "Reef" });
  const included = await cached("film", { where: { id: film }, include: { people: true } });
  const filtered = await cached("film", { where: { people: { name: "Ada" } } });
  await add("credit", { job: "camera", film_id: film, person_id: person });
  assert.equal((await included()).data[0].people.length, 1);
  assert.equal((await filtered()).data.length, 1);
  const credits = await cached("credit", {});
  await ok("PATCH", `/api/film/${film}`, { people: [] });
  assert.equal((await credits()).data.length, 0);
});

test("answers that depend on the time last a minute at most", async () => {
  await saveModel("event", [{ name: "name", type: "string" }, { name: "today", type: "virtual", expression: "date('now')" }]);
  await saveModel("offer", [{ name: "ends_at", type: "datetime" }]);
  await ok("PUT", "/system/roles/public", { permissions: { offer: { read: { filter: { ends_at: { _gt: "$now" } } } } } });
  await add("event", { name: "dive" });
  await cached("event", {});
  await cached("offer", {}, "");
  await cached("author", {});
  const { ttl } = await ok("POST", "/custom/ttl", {});
  assert.ok(ttl.event <= 60 && ttl.offer <= 60, JSON.stringify(ttl));
  assert.ok(ttl.author > 60, JSON.stringify(ttl));
});

test("code that changes the rows it got from a query does not change the cached answer", async () => {
  const id = await add("author", { name: "quiet" });
  await ok("POST", "/custom/change");
  await ok("POST", "/custom/change");
  const again = await ok("POST", "/custom/change");
  assert.equal(again.data.find((a: any) => a.id === id).name, "quiet");
});

test("an extension that writes with SQL refreshes the cache with invalidateModel, cascades included", async () => {
  const author = await add("author", { name: "SQL" });
  const article = await add("article", { title: "By SQL", author_id: author });
  const ask = await cached("article", { where: { id: article } });
  await sql(`DELETE FROM author WHERE id = ${author}`, "author");
  assert.equal((await ask()).data[0].author_id, null);
});

test("a write leaves the answers it cannot change in the cache", async () => {
  const tags = await cached("tag", {});
  const authors = await cached("author", {});
  const article = await add("article", { title: "Unrelated" });
  await ok("PATCH", `/api/article/${article}`, { title: "Still unrelated" });
  await ok("DELETE", `/api/article/${article}`);
  assert.equal((await tags()).meta.cached, true);
  assert.equal((await authors()).meta.cached, true);
  // Renaming an author does not touch the articles; deleting one does.
  const articles = await cached("article", {});
  const author = await add("author", { name: "Renamed" });
  await ok("PATCH", `/api/author/${author}`, { name: "Renamed again" });
  assert.equal((await articles()).meta.cached, true);
});

test("after any series of writes, cached answers equal fresh ones", async () => {
  // Same numbers every run, so a failure can be repeated.
  let seed = 20261225;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = <T>(list: T[]) => list[random(list.length)];
  const names = ["a", "b", "c"];
  const ids: Record<string, number[]> = { author: [], tag: [], article: [], comment: [], reaction: [] };
  const data = (model: string): object =>
    ({
      author: () => ({ name: pick(names) }),
      tag: () => ({ name: pick(names) }),
      article: () => ({ title: pick(names), status: pick(names), author_id: pick([null, ...ids.author]), tags: ids.tag.filter(() => random(2)) }),
      comment: () => ({ text: pick(names), article_id: pick(ids.article) }),
      reaction: () => ({ kind: pick(names), comment_id: pick(ids.comment) }),
    })[model]!();
  const parent: Record<string, string> = { comment: "article", reaction: "comment" };
  const queries: [string, object][] = [
    ["author", {}],
    ["article", { include: { author: true, tags: true } }],
    ["article", { where: { author: { name: "a" } } }],
    ["article", { where: { tags: { _none: { name: "b" } } }, count: true }],
    ["tag", { where: { articles: { author: { name: "c" } } } }],
    ["comment", { where: { article: { tags: { name: "a" } } }, include: { article: { include: { author: true } } } }],
    ["reaction", { include: { comment: { where: { article: { status: "b" } } } } }],
    ["counter", {}],
  ];
  let hits = 0;
  for (let step = 0; step < 120; step++) {
    const model = pick(Object.keys(ids));
    const id = ids[model].length ? pick(ids[model]) : null;
    if (parent[model] && !ids[parent[model]].length) continue;
    const action = id === null ? 0 : random(4);
    if (action < 2) ids[model].push(await add(model, data(model)));
    else if (action === 2) await ok("PATCH", `/api/${model}/${id}`, data(model));
    else {
      await ok("DELETE", `/api/${model}/${id}`);
      for (const m of Object.keys(ids)) ids[m] = (await ok("POST", `/api/${m}/query`, { withDeleted: true, select: ["id"], limit: 100, where: { id: { _in: ids[m] } } })).data.map((r: any) => r.id);
    }
    await Promise.all(
      queries.map(async ([m, payload]) => {
        // withDeleted never uses the cache, and none of these models has a trash: same question, fresh answer.
        const [kept, fresh] = await Promise.all([ok("POST", `/api/${m}/query`, payload), ok("POST", `/api/${m}/query`, { ...payload, withDeleted: true })]);
        if (kept.meta.cached) hits++;
        assert.deepEqual(kept.data, fresh.data, `step ${step}: ${model} changed, ${m} ${JSON.stringify(payload)}`);
        assert.equal(kept.meta.total, fresh.meta.total);
      }),
    );
  }
  assert.ok(hits > 100, `the cache was really used (${hits} answers)`);
});

test("an API key records its last use once a minute, not on every request", async () => {
  const { id, key } = await ok("POST", "/system/api-keys", { name: "site", scopes: { author: ["read"] } });
  const db = await openDatabase(database);
  try {
    const lastUsed = async () => (await db.getOne<{ at: string | null }>(`SELECT last_used_at AS at FROM _sr_api_keys WHERE id = ?`, [id]))!.at;
    const setLastUsed = (at: string) => db.run(`UPDATE _sr_api_keys SET last_used_at = ? WHERE id = ?`, [at, id]);
    const use = () => ok("POST", "/api/author/query", {}, key);
    assert.equal(await lastUsed(), null);
    await use();
    assert.ok(await lastUsed(), "the first use is recorded at once");

    const recent = new Date(Date.now() - 20_000).toISOString();
    await setLastUsed(recent);
    await use();
    assert.equal(await lastUsed(), recent, "used again within the minute: nothing is written");

    const old = new Date(Date.now() - 61_000).toISOString();
    await setLastUsed(old);
    await use();
    assert.ok((await lastUsed())! > old, "after a minute the date moves on");

    await ok("PATCH", `/system/api-keys/${id}`, { revoked: true });
    assert.equal((await call("POST", "/api/author/query", {}, key)).status, 401, "a revoked key stops at once");
  } finally {
    await db.close();
  }
});
