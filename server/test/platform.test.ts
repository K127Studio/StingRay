// Webhooks with conditions, apps run by an extension, what an app remembers about a record, and who uses a file.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { RUN_ENDPOINT, sleep, startServer, startSite, until } from "./harness.js";

const APP = {
  id: "echo",
  name: "Echo",
  version: "1.0.0",
  summary: "Test app",
  events: ["beforeUpdate", "afterCreate", "afterUpdate"],
  permissions: { records: "write" },
  options: [{ key: "target", label: "Target", type: "field", required: true }],
};
const APP_CODE = `export default {
  async run({ event, id, model, record, options, input, services, log }) {
    const notes = await services.records.notes(model.name, id);
    log("run " + event + " " + (notes?.times ?? 0));
    await services.records.setNotes(model.name, id, { times: (notes?.times ?? 0) + 1 });
    if (input?.fail) throw new Error("no luck");
    if (event === "manual") return { type: "respond", data: { said: record[options.target], input, times: notes?.times ?? 0 } };
  },
};`;
/** Tells who wrote, as a hook sees it. */
const HOOKS = `export default { model: "places", afterUpdate({ app, result }, { db }) {
  if (result.title === "by app") db.run("INSERT INTO seen (who) VALUES (?)", [app ?? "nobody"]);
} };`;
const WRITER = { ...APP, id: "writer", name: "Writer", events: ["afterCreate"], options: [] };

let server: Awaited<ReturnType<typeof startServer>>;
let site: Awaited<ReturnType<typeof startSite>>;
let key = "";
const ok: typeof server.ok = (...args) => server.ok(...args);
const run: typeof server.run = (...args) => server.run(...args);
const runs = (app: string) => ok("GET", `/system/apps/${app}/runs`) as Promise<any[]>;

before(async () => {
  site = await startSite();
  server = await startServer("platform", {
    "apps/options/app.json": JSON.stringify({ id: "options", name: "Options", version: "1.0.0", summary: "Test app", events: ["afterUpdate"], permissions: {}, settings: [{ key: "tone", label: "Tone", type: "text" }, { key: "size", label: "Size", type: "number" }, { key: "key", label: "Key", type: "secret" }], options: [] }),
    "apps/options/index.mjs": "export default { run: () => null };",
    "apps/languages/app.json": JSON.stringify({ id: "languages", name: "Languages", version: "1.0.0", summary: "Test app", events: ["afterUpdate"], permissions: {}, requires: { i18n: true }, options: [{ key: "fields", label: "Fields", type: "fields", translatable: true }] }),
    "apps/languages/index.mjs": "export default { run: () => null };",
    "endpoints/test.mjs": RUN_ENDPOINT,
    "hooks/places.mjs": HOOKS,
    "apps/echo/app.json": JSON.stringify(APP),
    "apps/echo/index.mjs": APP_CODE,
    "apps/writer/app.json": JSON.stringify(WRITER),
    "apps/writer/index.mjs": `export default { run: () => ({ type: "update", data: { title: "by app" } }) };`,
  });
  const fields = [{ name: "title", type: "string" }, { name: "status", type: "string" }, { name: "body", type: "json" }, { name: "cover", type: "media" }, { name: "story", type: "richtext" }];
  for (const name of ["notes", "places"]) await ok("PUT", `/system/models/${name}`, { model: { name, fields, relations: [], softDelete: true } });
  key = (await ok("POST", "/system/api-keys", { name: "The shop", scopes: { "*": ["read", "create", "update", "delete"] } })).key;
  await run("db.run", "CREATE TABLE seen (who TEXT)");
});
after(async () => {
  site?.close();
  await server?.stop();
});

test("a webhook sends only what its conditions let through, and says who made the change", async () => {
  const wrong = await server.call("POST", "/system/webhooks", { name: "x", url: site.url, model: "notes", conditions: { status: { _like: "a" } } });
  assert.equal(wrong.status, 400);
  const { id: hookId } = await ok("POST", "/system/webhooks", { name: "ready", url: `${site.url}/full`, model: "notes", events: ["create", "update"], conditions: { _became: { status: "ready" } } });
  await ok("POST", "/system/webhooks", { name: "light", url: `${site.url}/light`, model: "notes", events: ["update"], content: "reference" });

  const { id } = (await ok("POST", "/api/notes", { title: "a", status: "new" }, key)).data;
  await ok("PATCH", `/api/notes/${id}`, { status: "ready" }, key);
  await ok("PATCH", `/api/notes/${id}`, { title: "b" });
  const at = (path: string) => site.received.filter((r) => r.path === path);
  assert.ok(await until(() => at("/light").length === 2 && at("/full").length === 1));
  await sleep(200);
  assert.equal(at("/full").length, 1, "only when it became ready");
  const full = at("/full")[0];
  assert.deepEqual([full.body.data.status, full.body.previous.status, full.body.changed, full.body.by], ["ready", "new", ["status"], { kind: "apiKey", id: 1, name: "The shop" }]);
  const { secret } = (await ok("GET", "/system/webhooks")).find((h: any) => h.id === hookId);
  assert.equal(full.headers["x-stingray-signature"], `sha256=${createHmac("sha256", secret).update(`${full.headers["x-stingray-timestamp"]}.${full.text}`).digest("hex")}`);

  const light = at("/light").map((r) => r.body).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  assert.deepEqual(light[1], { event: "notes.update", model: "notes", id, changed: ["title"], by: { kind: "user", id: 1, name: null }, timestamp: light[1].timestamp }, "the record stays home");

  await ok("PATCH", `/system/webhooks/${hookId}`, { conditions: null, content: "reference" });
  const saved = (await ok("GET", "/system/webhooks")).find((h: any) => h.id === hookId);
  assert.deepEqual([saved.conditions, saved.content], [null, "reference"]);
});

test("a connected app runs only when its conditions are met", async () => {
  await ok("POST", "/system/apps/echo/install", { version: "1.0.0" });
  const url = "/system/apps/echo/connections";
  assert.equal((await server.call("POST", url, { model: "notes", events: ["afterUpdate"], options: { target: "title" }, conditions: { a: { _x: 1 } } })).status, 400);
  const c = await ok("POST", url, { model: "notes", events: ["afterUpdate", "beforeUpdate"], options: { target: "title" }, conditions: { _became: { status: "done" } } });
  assert.deepEqual(c.conditions, { _became: { status: "done" } });
  const { id } = (await ok("POST", "/api/notes", { title: "job", status: "todo" })).data;
  await ok("PATCH", `/api/notes/${id}`, { title: "job 2" });
  await ok("PATCH", `/api/notes/${id}`, { status: "done" });
  await ok("PATCH", `/api/notes/${id}`, { title: "job 3" });
  assert.ok(await until(async () => (await runs("echo")).filter((r) => r.status === "success").length === 2));
  await sleep(200);
  assert.deepEqual((await runs("echo")).map((r) => r.event).sort(), ["afterUpdate", "beforeUpdate"]);
  await ok("DELETE", `${url}/${c.id}`);
});

test("an extension runs an app on a record, with an input, and gets its answer", async () => {
  const c = await run("apps.saveConnection", "echo", null, { model: "places", events: [], options: { target: "title" } });
  assert.deepEqual((await run("apps.connections", "echo")).map((x: any) => [x.id, x.events]), [[c.id, []]], "connected without events: it runs only when asked");
  const { id } = (await ok("POST", "/api/places", { title: "Kampot" })).data;
  assert.deepEqual(await run("apps.run", "echo", { model: "places", id, input: { check: true } }), { said: "Kampot", input: { check: true }, times: 0 });
  assert.equal((await run("apps.run", "echo", { model: "places", id })).times, 1, "it remembers something about the record");
  const last = (await runs("echo"))[0];
  assert.deepEqual([last.event, last.status, last.record_id], ["manual", "success", String(id)]);

  const refused = async (...args: unknown[]) => (await server.call("POST", "/custom/run", { name: "apps.run", args })).json.error;
  assert.equal(await refused("echo", { model: "places", id, input: { fail: true } }), "no luck");
  assert.match(await refused("echo", { model: "people", id }), /not connected/);
  assert.match(await refused("echo", { model: "places", id: 999 }), /not found/);

  await ok("DELETE", `/api/places/${id}`);
  assert.equal((await run("db.all", "SELECT * FROM _sr_app_notes WHERE model = 'places'")).length, 1, "still in the trash");
  await ok("DELETE", `/system/trash/places/${id}`);
  assert.equal((await run("db.all", "SELECT * FROM _sr_app_notes WHERE model = 'places'")).length, 0, "forgotten with the record");
});

test("a hook knows which app wrote", async () => {
  await ok("POST", "/system/apps/writer/install", { version: "1.0.0" });
  await ok("POST", "/system/apps/writer/connections", { model: "places", events: ["afterCreate"], options: {} });
  const { id } = (await ok("POST", "/api/places", { title: "x" })).data;
  assert.ok(await until(async () => (await run("db.all", "SELECT who FROM seen")).length === 1));
  await ok("PATCH", `/api/places/${id}`, { title: "by app" });
  assert.ok(await until(async () => (await run("db.all", "SELECT who FROM seen")).length === 2));
  assert.deepEqual((await run("db.all", "SELECT who FROM seen")).map((r: any) => r.who), ["writer", "nobody"]);
});

test("who uses a file: fields, rich text, JSON, translations, drafts and the trash", async () => {
  const text = (name: string, extra = {}) => ({ name, type: "text", ...extra });
  await ok("PUT", "/system/components/card", { fields: [{ name: "picture", type: "media" }] });
  await ok("PUT", "/system/models/pages", {
    model: { name: "pages", drafts: true, i18n: { enabled: true, locales: ["en", "it"], defaultLocale: "en" }, relations: [], fields: [text("intro", { translatable: true }), { name: "cards", type: "component", component: "card", repeatable: true }] },
  });
  const files: any[] = [];
  for (let i = 0; i < 12; i++) files.push(await ok("POST", "/custom/upload", `file ${i}`));
  const [cover, inStory, inJson, translated, drafted, trashed, inCard, free] = files;
  const twin = files.find((f) => f.id >= 10 && String(f.id).startsWith("1"))!;
  const note = (await ok("POST", "/api/notes", { cover: cover.id, story: { type: "doc", content: [{ type: "image", attrs: { src: inStory.url } }] }, body: { modules: [{ picture: `https://cms.example.com${inJson.url}?w=300` }] } })).data;
  const page = (await ok("POST", "/api/pages", { intro: "x", _status: "published", cards: [{ picture: inCard.id }], _translations: { it: { intro: `![](${translated.url})` } } })).data;
  await ok("PATCH", `/api/pages/${page.id}`, { intro: `![](${drafted.url})` });
  const gone = (await ok("POST", "/api/notes", { cover: trashed.id })).data;
  await ok("DELETE", `/api/notes/${gone.id}`);

  const usage = async (file: any) => (await ok("GET", `/system/media/${file.id}/usage`)).map((u: any) => [u.model, u.id, u.field]);
  assert.deepEqual(await usage(cover), [["notes", note.id, "cover"]]);
  assert.deepEqual(await usage(inStory), [["notes", note.id, "story"]]);
  assert.deepEqual(await usage(inJson), [["notes", note.id, "body"]]);
  assert.deepEqual(await usage(translated), [["pages", page.id, "intro"]]);
  assert.deepEqual(await usage(drafted), [["pages", page.id, "intro"]]);
  assert.deepEqual(await usage(trashed), [["notes", gone.id, "cover"]]);
  assert.deepEqual(await usage(inCard), [["pages", page.id, "cards"]]);
  assert.deepEqual(await usage(free), []);
  assert.deepEqual(await run("media.usage", twin.id), [], "file 1 is not file 10");

  assert.deepEqual((await run("media.inRecord", "notes", { cover: cover.id, story: null, body: { a: inJson.url } })).sort(), [cover.id, inJson.id].sort());
  const unused = (await ok("GET", "/system/media?unused=1")).map((f: any) => f.id);
  assert.ok(unused.includes(free.id) && !unused.includes(cover.id) && !unused.includes(inCard.id));
});

test("a backup made by an older version gets the new columns when it is restored", async () => {
  await run("db.run", "ALTER TABLE _sr_webhooks DROP COLUMN conditions");
  const { name } = await ok("POST", "/system/backups", { content: "db" });
  await ok("POST", `/system/backups/${name}/restore`);
  await ok("POST", "/system/webhooks", { name: "after", url: site.url, model: "notes", conditions: { status: "x" } });
});

test("an extension reads and changes the settings of an app, one at a time; secrets stay in", async () => {
  await ok("POST", "/system/apps/options/install", { version: "1.0.0" });
  await run("apps.saveSettings", "options", { tone: "calm", key: "sk-SECRET" });
  await run("apps.saveSettings", "options", { size: 3 });
  assert.deepEqual(await run("apps.settings", "options"), { tone: "calm", size: 3 });
  assert.equal((await ok("GET", "/system/apps/options")).installed.secrets.key.stored, true);
  assert.equal(await run("apps.settings", "nothing"), null);
});

test("fields that keep every language in one column: checked in the schema, offered to the apps", async () => {
  const model = (fields: object[], i18n: object = { enabled: true, locales: ["en", "it"], defaultLocale: "en" }) => ({ model: { name: "beers", fields, relations: [], i18n } });
  const refused = async (fields: object[], i18n?: object) => (await server.call("PUT", "/system/models/beers", model(fields, i18n))).status;
  assert.equal(await refused([{ name: "name", type: "integer", perLanguage: true }]), 400);
  assert.equal(await refused([{ name: "name", type: "text", perLanguage: true, translatable: true }]), 400);
  assert.equal(await refused([{ name: "name", type: "text", perLanguage: true }], { enabled: false }), 400);
  await ok("PUT", "/system/models/beers", model([{ name: "name", type: "text", perLanguage: true }, { name: "code", type: "string" }]));
  await ok("POST", "/system/apps/languages/install", { version: "1.0.0" });
  // One field per language is enough for an app that needs languages, and its list shows only such fields.
  const wrong = await server.call("POST", "/system/apps/languages/connections", { model: "beers", events: [], options: { fields: ["code"] } });
  assert.equal(wrong.status, 400);
  const saved = await ok("POST", "/system/apps/languages/connections", { model: "beers", events: [], options: { fields: ["name"] } });
  assert.equal(JSON.stringify(saved).includes('"name"'), true);
});
