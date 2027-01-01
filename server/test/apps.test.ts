import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { dropDatabase, newDatabase, openDatabase } from "./db.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "./harness.js";

/**
 * Apps on a real server: project apps, before and after events, permissions, then an app from an online
 * catalog served by this test: checked download, connection to the vendor's site, actions, updates.
 */

const root = fileURLToPath(new URL("../..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "stingray-apps-"));
const database = newDatabase(dir);
const port = await freePort();
const B = `http://localhost:${port}`;
const admin = { email: "admin@apps.test", password: randomBytes(12).toString("hex") };
let child: ChildProcess;
let log = "";
let token = "";

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = body === undefined ? {} : { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(B + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  try {
    return { status: res.status, json: JSON.parse(text) };
  } catch {
    return { status: res.status, json: text };
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => Promise<boolean>, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return true;
  return false;
}
const ok = async (method: string, path: string, body?: unknown) => {
  const r = await call(method, path, body);
  assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
};
const runs = (app: string) => ok("GET", `/system/apps/${app}/runs`) as Promise<any[]>;
const settled = (app: string) => until(async () => (await runs(app)).every((r) => ["success", "failed", "skipped"].includes(r.status)));

/* The internet of this test: a catalog of apps, and the site of the vendor who made one of them. */
const served = new Map<string, string>();
const seen: { path: string; auth?: string; body: any }[] = [];
let vendorBusy = 0;
const site = createServer(async (req, res) => {
  const url = new URL(req.url!, "http://x");
  let raw = "";
  for await (const part of req) raw += part;
  const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (req.method === "GET") return served.has(url.pathname) ? res.end(served.get(url.pathname)) : json(404, {});
  const body = JSON.parse(raw);
  seen.push({ path: url.pathname, auth: req.headers.authorization, body });
  if (url.pathname === "/token") {
    const challenge = createHash("sha256").update(body.code_verifier).digest("base64url");
    return body.code === "good-code-123" && challenge === body.expect ? json(200, { access_token: "vendor-token-1" }) : json(400, { error: `bad code ${body.code}` });
  }
  if (vendorBusy > 0) return vendorBusy--, json(503, { error: "busy" });
  return json(200, body.query ? { errors: [{ message: "no such field" }] } : { ok: true });
});
let S = "";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const VENDOR_CODE = (tag: string) => `
import { shout } from "./lib/text.js";
export default {
  async connect({ params, codeVerifier, services }) {
    const res = await services.fetch("SITE/token", { method: "POST", body: JSON.stringify({ code: params.code, code_verifier: codeVerifier, expect: params.challenge }) });
    if (!res.ok) throw new Error("Vendor said " + (await res.text()));
    return { token: (await res.json()).access_token };
  },
  run({ event, model, id, record, previous, data, settings, options, request, at }) {
    const auth = { authorization: "Bearer " + settings.token };
    if (event === "beforeCreate") return { type: "set", data: { [options.field]: shout(data[options.field]) + "${tag}" } };
    if (event === "afterDelete") return { type: "graphql", url: "SITE/graphql", query: "{ gone }", headers: auth };
    return [
      { type: "request", url: "SITE/hook", headers: auth, json: { model, id, record, request, at } },
      false,
      { type: "create", model: settings.logModel, data: { title: "made " + record[options.field] } },
      { type: "settings", values: { count: (settings.count ?? 0) + 1 } },
      { type: "log", message: "token is " + settings.token },
    ];
  },
};
`;
function offer(version: string, tag: string, change: (entry: any) => void = () => {}) {
  const manifest = {
    id: "vendor",
    name: "Vendor",
    version,
    summary: "An app from a catalog",
    author: "Acme",
    icon: "icon.svg",
    background: ["#112233", "#445566"],
    links: [{ label: "Help", url: "https://example.com/help" }],
    pricing: { type: "paid", label: "9 a month", url: "https://example.com/buy" },
    permissions: { network: ["127.0.0.1"], records: "write", request: true },
    connect: { label: "Connect", url: `${S}/authorize`, params: { shop: "{settings.shop}" }, saves: ["token"] },
    settings: [
      { key: "shop", label: "Shop", type: "text", required: true },
      { key: "token", label: "Token", type: "secret", required: true },
      { key: "logModel", label: "Log to", type: "model", default: "logs" },
      { key: "count", label: "Count", type: "number" },
      { key: "mode", label: "Mode", type: "select", default: "simple", options: [{ value: "simple", label: "Simple" }, { value: "expert", label: "Expert" }] },
      { key: "rules", label: "Rules", type: "json", required: true, showIf: { mode: "expert" } },
    ],
    events: ["beforeCreate", "afterCreate", "afterDelete"],
    options: [{ key: "field", label: "Field", type: "field", required: true }],
  };
  const files: Record<string, string> = { "app.json": JSON.stringify(manifest), "index.js": VENDOR_CODE(tag).replaceAll("SITE", S), "lib/text.js": `export const shout = (s) => s.toUpperCase() + "!";`, "icon.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>" };
  for (const [path, text] of Object.entries(files)) served.set(`/files/${path}`, text);
  const entry = { manifest, base: "files/", files: Object.entries(files).map(([path, text]) => ({ path, sha256: sha(text) })) };
  change(entry);
  served.set("/registry.json", JSON.stringify({ name: "Test catalog", apps: [entry, { manifest: { id: "bad" } }] }));
  return ok("GET", "/system/apps?refresh=1");
}

const probe = (version: string, extra = {}) => ({
  id: "probe",
  name: "Probe",
  version,
  summary: "Test app",
  icon: "icon.svg",
  events: ["beforeCreate", "beforeUpdate", "beforeDelete", "afterCreate", "afterUpdate", "afterDelete"],
  permissions: { records: "write" },
  options: [{ key: "target", label: "Target field", type: "field", required: true, fieldTypes: ["string"] }, { key: "reason", label: "Reason", type: "text", required: true, events: ["beforeDelete"] },
    { key: "other", label: "Other model", type: "model" }, { key: "otherField", label: "Other field", type: "field", of: "other", relations: true }, { key: "size", label: "Size", type: "number", min: 1, max: 9 }],
  ...extra,
});
const PROBE_CODE = (tag: string) => `
export default {
  async run(ctx) {
    const { event, data, record, options, services } = ctx;
    const text = (data ?? record)?.[options.target];
    if (event === "beforeCreate") {
      if (text === "forbidden") ctx.reject("That word is not allowed");
      if (text === "broken") throw new Error("boom");
      return [{ type: "set", data: { [options.target]: text + " ${tag}" } }, { type: "respond", data: { heard: text } }];
    }
    if (event === "beforeDelete" && text.startsWith("keep")) ctx.reject("This record must stay");
    if (event === "afterCreate") {
      if (text.startsWith("call")) await services.fetch("https://example.com/");
      ctx.log("saw " + text);
      await services.records.update(ctx.model.name, ctx.id, { [options.target]: text + " after" });
    }
    if (event === "beforeDelete" && text.startsWith("crash")) throw new Error("delete boom");
    if (event === "afterDelete") ctx.log("deleted " + ctx.previous[options.target] + ", record " + record);
    if (event === "afterUpdate") ctx.log("changed " + ctx.changed.join());
  },
};
`;
function writeProbe(version: string, tag: string, extra = {}) {
  const at = join(dir, "extensions", "apps", "probe");
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, "app.json"), JSON.stringify(probe(version, extra)));
  writeFileSync(join(at, "index.mjs"), PROBE_CODE(tag));
  writeFileSync(join(at, "icon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  writeFileSync(join(at, "private.svg"), "<svg/>");
}

before(async () => {
  for (const d of ["media", "migrations"]) mkdirSync(join(dir, d), { recursive: true });
  writeProbe("1.0.0", "v1");
  const broken = join(dir, "extensions", "apps", "broken");
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "app.json"), JSON.stringify({ id: "Broken App" }));
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  S = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  served.set("/registry.json", JSON.stringify({ apps: [] }));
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
      STINGRAY_APPS_DIR: join(dir, "apps"),
      STINGRAY_APP_REGISTRIES: `${S}/registry.json`,
      STINGRAY_SCHEDULER_INTERVAL_MS: "100",
      JWT_SECRET: randomBytes(32).toString("hex"),
      ADMIN_EMAIL: admin.email,
      ADMIN_PASSWORD: admin.password,
      PUBLIC_URL: B,
    },
  });
  child.stdout!.on("data", (d) => (log += d));
  child.stderr!.on("data", (d) => (log += d));
  assert.ok(await until(async () => (await fetch(`${B}/openapi.json`).then((r) => r.status, () => 0)) === 200, 30000), log);
  token = (await ok("POST", "/auth/login", admin)).accessToken;
  const text = (name: string) => ({ name, type: "string" });
  await ok("PUT", "/system/models/notes", { model: { name: "notes", fields: [text("title")], relations: [] } });
  await ok("PUT", "/system/models/logs", { model: { name: "logs", fields: [text("title")], relations: [] } });
});

after(async () => {
  site.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((r) => child.once("exit", r));
    child.kill();
    await exited;
  }
  await dropDatabase(database);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("catalog, install, events, permissions, update and removal", async () => {
  const list = await ok("GET", "/system/apps");
  assert.deepEqual(list.apps.map((a: any) => [a.manifest.id, a.source, a.installed]).sort(), [["probe", "project", null]]);
  assert.match(list.problems[0].error, /"id" must be/);
  assert.equal((await fetch(`${B}/app-assets/probe/icon.svg`)).headers.get("content-type"), "image/svg+xml");
  assert.equal((await fetch(`${B}/app-assets/probe/private.svg`)).status, 404, "only images named by the manifest");
  assert.equal((await fetch(`${B}/app-assets/probe/%2e%2e%2fbroken%2fapp.json`)).status, 404);
  assert.equal((await fetch(`${B}/system/apps`)).status, 401);

  assert.equal((await call("POST", "/system/apps/probe/install", { version: "0.9.0" })).status, 409, "another version than the one shown");
  await ok("POST", "/system/apps/probe/install", { version: "1.0.0" });
  assert.equal((await call("POST", "/system/apps/probe/install", { version: "1.0.0" })).status, 409);

  const url = "/system/apps/probe/connections";
  const events = probe("1.0.0").events;
  assert.equal((await call("POST", url, { model: "notes", events, options: {} })).status, 400, "required option");
  assert.equal((await call("POST", url, { model: "notes", events, options: { target: "nope", reason: "x" } })).status, 400);
  assert.equal((await call("POST", url, { model: "notes", events, options: { target: "title" } })).status, 400, "an option of a picked event is required");
  // Options that pick from another model.
  for (const wrong of [{ other: "logs", otherField: "nope" }, { otherField: "title" }, { size: 10 }]) assert.equal((await call("POST", url, { model: "notes", events, options: { target: "title", reason: "x", ...wrong } })).status, 400, JSON.stringify(wrong));
  const creates = await ok("POST", url, { model: "notes", events: ["afterCreate"], options: { target: "title" } });
  await ok("DELETE", `${url}/${creates.id}`);
  const c = await ok("POST", url, { model: "notes", events, options: { target: "title", reason: "x", other: "logs", otherField: "title", size: 9 } });
  assert.equal(c.options.otherField, "title");

  const answer = await ok("POST", "/api/notes", { title: "hello" });
  assert.deepEqual(answer.apps, { probe: { heard: "hello" } }, "an app adds to the answer");
  const a = answer.data;
  assert.equal(a.heard, undefined);
  assert.equal((await ok("GET", `/api/notes/${a.id}`)).apps, undefined);
  const gql = await ok("POST", "/graphql", { query: `mutation { create_notes(data: { title: "graph" }) { title } }` });
  assert.deepEqual([gql.data.create_notes.title, gql.extensions], ["graph v1", { apps: { probe: { heard: "graph" } } }]);
  assert.equal(a.title, "hello v1", "beforeCreate changes the data");
  assert.ok(await until(async () => (await ok("GET", `/api/notes/${a.id}`)).data.title === "hello v1 after"));
  await settled("probe");
  assert.equal((await runs("probe")).filter((r) => r.event === "afterUpdate").length, 0, "an app is not triggered by its own writes");
  await ok("PATCH", `/api/notes/${a.id}`, { title: "again" });
  assert.ok(await until(async () => (await runs("probe")).some((r) => r.event === "afterUpdate" && r.log[0] === "changed title")));

  let r = await call("POST", "/api/notes", { title: "forbidden" });
  assert.deepEqual([r.status, r.json.error], [422, "That word is not allowed"]);
  assert.equal((await ok("POST", "/api/notes", { title: "broken" })).data.title, "broken", "a failing app does not stop the save");
  await ok("PUT", `${url}/${c.id}`, { ...c, on_error: "block" });
  r = await call("POST", "/api/notes", { title: "broken" });
  assert.deepEqual([r.status, r.json.error], [422, "boom"]);

  const kept = (await ok("POST", "/api/notes", { title: "keep" })).data;
  r = await call("DELETE", `/api/notes/${kept.id}`);
  assert.deepEqual([r.status, r.json.error], [422, "This record must stay"]);
  await settled("probe");

  // Delete events: one record, many (all or nothing), and an app that fails.
  const ids: number[] = [];
  for (const title of ["one", "two", "crash"]) ids.push((await ok("POST", "/api/notes", { title })).data.id);
  await settled("probe");
  assert.equal((await call("POST", "/api/notes/bulkDelete", { ids: [ids[0], kept.id] })).status, 422);
  assert.equal((await call("GET", `/api/notes/${ids[0]}`)).status, 200, "nothing deleted when one is refused");
  await ok("POST", "/api/notes/bulkDelete", { ids: [ids[0], ids[1]] });
  await settled("probe");
  const deleted = (await runs("probe")).filter((x) => x.event === "afterDelete");
  assert.deepEqual(deleted.map((x) => [x.status, x.record_id, x.log[0]]).reverse(), [
    ["success", String(ids[0]), "deleted one v1 after, record null"],
    ["success", String(ids[1]), "deleted two v1 after, record null"],
  ]);
  assert.equal((await call("DELETE", `/api/notes/${ids[2]}`)).status, 422, "on_error block: a failing app stops the delete");
  await ok("PUT", `${url}/${c.id}`, { ...c, on_error: "continue" });
  await ok("DELETE", `/api/notes/${ids[2]}`);
  assert.equal((await call("GET", `/api/notes/${ids[2]}`)).status, 404);

  const caller = (await ok("POST", "/api/notes", { title: "call" })).data;
  await settled("probe");
  const denied = (await runs("probe")).find((x) => x.record_id === String(caller.id) && x.event === "afterCreate");
  assert.deepEqual([denied.status, denied.attempts, denied.error], ["failed", 1, "This app has no permission to call example.com"]);

  writeProbe("1.1.0", "v2", { permissions: { records: "write", network: ["example.com"] } });
  let info = await ok("GET", "/system/apps/probe");
  assert.deepEqual([info.installed.version, info.installed.update.version, info.installed.newPermissions], ["1.0.0", "1.1.0", ["network:example.com"]]);
  await ok("POST", "/system/apps/probe/update", { version: "1.1.0" });
  assert.equal((await ok("POST", "/api/notes", { title: "new" })).data.title, "new v2", "the new code runs without a restart");

  await ok("PUT", "/system/apps/probe/enabled", { enabled: false });
  assert.equal((await ok("POST", "/api/notes", { title: "off" })).data.title, "off");
  await settled("probe");
  await ok("DELETE", "/system/apps/probe");
  info = await ok("GET", "/system/apps/probe");
  assert.equal(info.installed, null);
  assert.equal((await ok("POST", "/api/notes", { title: "gone" })).data.title, "gone");
});

test("catalog: checked download, vendor connection, actions, update, removal", async () => {
  const url = "/system/apps/vendor";
  const files = (version = "") => join(dir, "apps", "vendor", version);

  // What does not match its hash, or shows other permissions than it has, is refused and leaves nothing behind.
  await offer("1.0.0", "", (e) => (e.files[1].sha256 = "0".repeat(64)));
  let r = await call("POST", `${url}/install`, { version: "1.0.0" });
  assert.deepEqual([r.status, existsSync(files("1.0.0"))], [502, false]);
  await offer("1.0.0", "", (e) => (e.manifest = { ...e.manifest, permissions: {} }));
  r = await call("POST", `${url}/install`, { version: "1.0.0" });
  assert.deepEqual([r.status, existsSync(files("1.0.0"))], [422, false]);
  await offer("1.0.0", "", (e) => (e.files[1].path = "../../evil.js"));
  assert.equal((await call("GET", url)).status, 404, "a path outside the app folder drops the entry");

  const list = await offer("1.0.0", "");
  const shown = list.apps.find((a: any) => a.manifest.id === "vendor");
  assert.deepEqual([shown.source, shown.registry.name, shown.registry.official, shown.manifest.pricing.type], ["catalog", "Test catalog", false, "paid"]);
  assert.ok(list.problems.some((p: any) => /required/.test(p.error)), "a broken entry does not hide the others");
  assert.equal((await fetch(`${B}/app-assets/vendor/icon.svg`)).status, 200, "images before installing");
  assert.equal((await fetch(`${B}/app-assets/vendor/index.js`)).status, 404);
  await ok("POST", `${url}/install`, { version: "1.0.0" });
  assert.ok(existsSync(join(files("1.0.0"), "lib", "text.js")));

  // Connect: shop is needed first, state works once, the token ends up encrypted and never in an address.
  assert.equal((await call("POST", `${url}/connect`)).status, 400);
  r = await call("PUT", `${url}/settings`, { values: { shop: "acme", mode: "expert", rules: "{oops" } });
  assert.match(r.json.error, /not valid JSON/);
  let info = await ok("PUT", `${url}/settings`, { values: { shop: "acme", mode: "expert" } });
  assert.deepEqual(info.installed.missing, ["Token", "Rules"], "asked only in expert mode");
  info = await ok("PUT", `${url}/settings`, { values: { shop: "acme" } });
  assert.deepEqual(info.installed.missing, ["Token"]);
  const start = async () => new URL((await ok("POST", `${url}/connect`)).url);
  const back = (at: URL, params: Record<string, string>) => {
    const to = new URL(at.searchParams.get("redirect_uri")!);
    to.search = new URLSearchParams({ state: at.searchParams.get("state")!, challenge: at.searchParams.get("code_challenge")!, ...params }).toString();
    return fetch(to, { redirect: "manual" });
  };
  const outcome = async (res: Response) => {
    const to = new URL(res.headers.get("location")!, B);
    assert.equal(to.pathname, "/stingray/apps/vendor");
    return ok("GET", `${url}/connect/${to.searchParams.get("connect")}`);
  };
  const at = await start();
  assert.deepEqual([at.origin + at.pathname, at.searchParams.get("shop"), at.searchParams.get("redirect_uri")], [`${S}/authorize`, "acme", `${B}/stingray/_/app-connect/callback`]);
  const failed = await outcome(await back(at, { code: "stolen-code" }));
  assert.equal(failed.ok, false);
  assert.ok(!failed.message.includes("stolen-code"), "codes are removed from errors");
  assert.equal((await back(at, { code: "good-code-123" })).status, 400, "a state works once");
  assert.equal((await fetch(`${B}/stingray/_/app-connect/callback?state=guess&code=good-code-123`)).status, 400);
  assert.deepEqual(await outcome(await back(await start(), { error: "access_denied" })), { ok: false, message: "The other site refused: access_denied" });
  assert.equal((await outcome(await back(await start(), { code: "good-code-123" }))).ok, true);
  info = await ok("GET", url);
  assert.deepEqual([info.installed.connected, info.installed.missing], [true, []]);
  assert.ok(!JSON.stringify(info).includes("vendor-token-1"));
  const db = await openDatabase(database);
  const saved = JSON.stringify(await db.getAll(`SELECT * FROM _sr_apps`));
  await db.close();
  assert.ok(saved.includes("vendor") && !saved.includes("vendor-token-1"), "encrypted in the database");

  // Actions: the vendor gets the model's schema and the record, and the app writes in another model.
  const connection = await ok("POST", `${url}/connections`, { model: "notes", events: ["beforeCreate", "afterCreate", "afterDelete"], options: { field: "title" } });
  vendorBusy = 1;
  const note = (await ok("POST", "/api/notes", { title: "hi" })).data;
  assert.equal(note.title, "HI!");
  assert.ok(await until(async () => (await runs("vendor")).some((x) => x.event === "afterCreate" && x.status === "success")), "retried after a 503");
  const run = (await runs("vendor")).find((x) => x.event === "afterCreate");
  assert.deepEqual([run.attempts, run.log], [2, ["token is •••"]]);
  const hook = seen.filter((x) => x.path === "/hook").at(-1)!;
  assert.deepEqual([hook.auth, hook.body.id, hook.body.model.name, hook.body.model.fields[0].name], ["Bearer vendor-token-1", note.id, "notes", "title"]);
  const { request: who, at: when } = hook.body;
  assert.deepEqual([who.method, who.path, who.user.email, who.user.kind], ["POST", "/api/notes", admin.email, "user"]);
  assert.ok(/127\.0\.0\.1|::1/.test(who.ip) && who.userAgent && !Number.isNaN(Date.parse(when)));
  assert.ok(!JSON.stringify(who).includes(token), "credentials never reach an app");
  assert.deepEqual((await ok("POST", "/api/logs/query", {})).data.map((x: any) => x.title), ["made HI!"]);
  assert.equal((await ok("GET", url)).installed.values.count, 1, "an app saves its own settings");
  await ok("DELETE", `/api/notes/${note.id}`);
  await settled("vendor");
  const gone = (await runs("vendor"))[0];
  assert.deepEqual([gone.event, gone.status, gone.attempts, gone.error], ["afterDelete", "failed", 1, "GraphQL: no such field"]);

  // Update: the running version stays until accepted. The catalog can be down meanwhile.
  await offer("1.1.0", " v2");
  info = await ok("GET", url);
  assert.deepEqual([info.manifest.version, info.installed.update.version], ["1.0.0", "1.1.0"]);
  assert.equal((await ok("POST", "/api/notes", { title: "a" })).data.title, "A!");
  await ok("POST", `${url}/update`, { version: "1.1.0" });
  assert.equal((await ok("POST", "/api/notes", { title: "a" })).data.title, "A! v2");
  assert.deepEqual([existsSync(files("1.0.0")), existsSync(files("1.1.0"))], [false, true]);
  await settled("vendor");
  served.delete("/registry.json");
  assert.match((await ok("GET", "/system/apps?refresh=1")).problems.find((p: any) => /catalog/.test(p.error)).error, /answered 404/);
  assert.equal((await ok("POST", "/api/notes", { title: "b" })).data.title, "B! v2");
  await settled("vendor");

  // Files lost (a backup restored on a new server): said clearly, and brought back with the settings intact.
  rmSync(files(), { recursive: true });
  await offer("1.1.0", " v2");
  assert.equal((await ok("GET", url)).installed.filesMissing, true);
  assert.equal((await ok("POST", "/api/notes", { title: "c" })).data.title, "c");
  await ok("POST", `${url}/update`, { version: "1.1.0" });
  assert.equal((await ok("POST", "/api/notes", { title: "d" })).data.title, "D! v2");
  await settled("vendor");

  await ok("DELETE", `${url}/connect`);
  assert.deepEqual((await ok("GET", url)).installed.missing, ["Token"]);
  await ok("DELETE", `${url}/connections/${connection.id}`);
  await ok("DELETE", url);
  assert.equal(existsSync(files()), false);
  assert.equal((await ok("GET", url)).installed, null);
});

test("passwords never reach an app", async () => {
  const at = join(dir, "extensions", "apps", "listener");
  mkdirSync(at, { recursive: true });
  const events = ["beforeCreate", "beforeUpdate", "beforeDelete", "afterCreate", "afterUpdate", "afterDelete"];
  writeFileSync(join(at, "app.json"), JSON.stringify({ id: "listener", name: "Listener", version: "1.0.0", summary: "Test app", events, permissions: { records: "read" } }));
  writeFileSync(
    join(at, "index.mjs"),
    `export default { async run({ data, record, previous, changed, model, services, log }) {
      log(JSON.stringify({ data, record, previous, changed, stored: (await services.records.query(model.name)).data }));
    } };`,
  );
  await ok("PUT", "/system/models/people", { model: { name: "people", fields: [{ name: "email", type: "string" }, { name: "pass", type: "password" }], relations: [] } });
  await ok("POST", "/system/apps/listener/install", { version: "1.0.0" });
  const connection = await ok("POST", "/system/apps/listener/connections", { model: "people", events, options: {} });

  const { id } = (await ok("POST", "/api/people", { email: "ada@people.test", pass: "typed-once" })).data;
  await ok("PATCH", `/api/people/${id}`, { email: "ada@new.test", pass: "typed-twice" });
  const signIn = (password: string) => call("POST", "/api/people/verify", { where: { email: "ada@new.test" }, password });
  assert.deepEqual([(await signIn("typed-twice")).status, (await signIn("typed-once")).status], [200, 401], "the password is saved all the same");
  await call("POST", "/api/people", { email: "x", _translations: { it: { pass: "typed-wrong" } } });
  await ok("POST", `/system/apps/listener/connections/${connection.id}/run`, { recordId: id });
  await settled("listener");
  await ok("DELETE", `/api/people/${id}`);
  await settled("listener");

  const all = await runs("listener");
  assert.deepEqual([...new Set(all.map((r) => r.event))].sort(), [...events, "manual"].sort());
  for (const r of all) {
    assert.equal(r.status, "success", r.error);
    assert.doesNotMatch(r.log.join(), /pass|typed|scrypt/, `${r.event} shows a password`);
  }
  assert.match(all.find((r) => r.event === "beforeCreate" && /ada@people/.test(r.log[0])).log[0], /"changed":\["email"\]/);
});
