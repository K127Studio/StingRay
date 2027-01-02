// The panel's roles, API key scopes, password fields and stored secrets, on a real server with a
// temporary database.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "./harness.js";
import { dropDatabase, newDatabase, onD1, openDatabase } from "./db.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "stingray-access-"));
const database = newDatabase(dir);
const port = await freePort();
const B = `http://localhost:${port}`;
const admin = { email: "admin@access.test", password: randomBytes(12).toString("hex") };
const jwtSecret = randomBytes(32).toString("hex");
let child: ChildProcess;
let log = "";
let adminT = "";
const tokens: Record<string, string> = {};

async function call(method: string, path: string, body?: unknown, auth = adminT) {
  const headers: Record<string, string> = {};
  if (auth.startsWith("key:")) headers["x-api-key"] = auth.slice(4);
  else if (auth) headers.authorization = `Bearer ${auth}`;
  if (body !== undefined && !(body instanceof FormData)) headers["content-type"] = "application/json";
  const res = await fetch(B + path, { method, headers, body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const text = await res.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, headers: res.headers };
}
const ok = async (method: string, path: string, body?: unknown, auth = adminT) => {
  const r = await call(method, path, body, auth);
  assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  return r.json;
};
const refused = async (status: number, method: string, path: string, body?: unknown, auth = adminT) => {
  const r = await call(method, path, body, auth);
  assert.equal(r.status, status, `${method} ${path}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  return r.json;
};

async function start() {
  log = "";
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
      JWT_SECRET: jwtSecret,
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
  adminT = (await ok("POST", "/auth/login", admin, "")).accessToken;
}
async function stop() {
  if (child?.exitCode !== null) return;
  const exited = new Promise((r) => child.once("exit", r));
  child.kill();
  await exited;
}

const model = (name: string, fields: any[], extra = {}) => ({ model: { name, fields, relations: [], ...extra } });
const person = async (role: string) => {
  const email = `${role}@access.test`;
  await ok("POST", "/system/users", { email, password: `${role}-password-1`, role });
  tokens[role] = (await ok("POST", "/auth/login", { email, password: `${role}-password-1` }, "")).accessToken;
};

before(async () => {
  for (const d of ["media", "migrations", "extensions"]) mkdirSync(join(dir, d), { recursive: true });
  await start();
  await ok("PUT", "/system/models/posts", model("posts", [{ name: "title", type: "string" }], { drafts: true, workflow: { enabled: true, publishRoles: [] } }));
  await ok("PUT", "/system/models/website_user", model("website_user", [{ name: "email", type: "string", unique: true }, { name: "password", type: "password", validation: { minLength: 8 } }]));
  await ok("PUT", "/system/roles/locked", { permissions: {}, panel: {} });
  await ok("PUT", "/system/roles/people", { permissions: {}, panel: { users: "write" } });
  for (const r of ["developer", "viewer", "locked", "people"]) await person(r);
});
after(async () => {
  await stop();
  await dropDatabase(database);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("panel levels: view, change, nothing", async () => {
  const { developer, viewer, locked } = tokens;
  assert.equal((await ok("GET", "/auth/me", undefined, viewer)).panel.schema, "read");
  assert.equal((await ok("GET", "/auth/me", undefined, locked)).panel.schema, "none");

  const { models } = await ok("GET", "/system/models", undefined, viewer);
  assert.deepEqual(models.find((m: any) => m.name === "posts").access, { read: true, create: false, update: false, delete: false, whole: true, hidden: [], readonly: [] });
  await refused(403, "PUT", "/system/models/x", model("x", [{ name: "a", type: "string" }]), viewer);
  await refused(403, "POST", "/api/posts", { title: "no" }, viewer);
  await refused(403, "POST", "/system/api-keys", { name: "no", scopes: { posts: ["read"] } }, viewer);
  await refused(403, "GET", "/system/settings", undefined, viewer);
  await refused(403, "GET", "/system/users", undefined, viewer);
  await refused(403, "GET", "/system/backups", undefined, viewer);

  await ok("PUT", "/system/models/x", model("x", [{ name: "a", type: "string" }]), developer);
  await ok("POST", "/api/x", { a: "1" }, developer);
  await refused(403, "PUT", "/system/settings/auth", { oauthProviders: {} }, developer);
  await refused(403, "GET", "/system/apps", undefined, developer);
  await refused(403, "GET", "/system/overview", undefined, locked);
  await refused(403, "POST", "/api/posts/query", {}, locked);
});

test("nobody gives, or takes, more access than they have", async () => {
  const { people, developer } = tokens;
  const users = await ok("GET", "/system/users", undefined, people);
  const id = (email: string) => users.find((u: any) => u.email === email).id;
  await refused(403, "POST", "/system/users", { email: "a@access.test", password: "long-password-1", role: "admin" }, people);
  await refused(403, "POST", "/system/users/invite", { email: "a@access.test", role: "developer" }, people);
  await refused(403, "PATCH", `/system/users/${id(admin.email)}`, { password: "stolen-password-1" }, people);
  await refused(403, "PATCH", `/system/users/${id("developer@access.test")}`, { password: "stolen-password-1" }, people);
  await refused(403, "PUT", "/system/roles/locked", { permissions: {}, panel: { settings: "write" } }, people);
  await refused(403, "PUT", "/system/roles/public", { permissions: { posts: { read: true } } }, people);
  assert.ok((await call("PATCH", `/system/users/${id("people@access.test")}`, { role: "locked" }, people)).status >= 400);
  // The schema does not lead to Stingray's own tables.
  assert.ok((await call("PUT", "/system/models/u", { model: { name: "u", table: "_sr_users", fields: [{ name: "password_hash", type: "string" }], relations: [] } }, developer)).status >= 400);
  assert.ok((await call("PUT", "/system/models/v", model("v", [{ name: "h", type: "virtual", expression: "(SELECT password_hash FROM _sr_users LIMIT 1)" }]), developer)).status >= 400);
  assert.ok((await call("PUT", "/system/models/w", model("w", [{ name: "h", type: "virtual", expression: "(SELECT password FROM website_user LIMIT 1)" }]), developer)).status >= 400);
  // A key cannot do more than its maker.
  await ok("PUT", "/system/roles/keys", { permissions: {}, panel: { apiKeys: "write", content: "read" } });
  await person("keys");
  await ok("POST", "/system/api-keys", { name: "r", scopes: { posts: ["read"] } }, tokens.keys);
  await refused(403, "POST", "/system/api-keys", { name: "w", scopes: { posts: ["create"] } }, tokens.keys);
  await refused(403, "POST", "/system/api-keys", { name: "m", scopes: { _media: ["create"] } }, tokens.keys);
});

test("password fields: hashed, never returned, checked by verify", async () => {
  const made = await ok("POST", "/api/website_user", { email: "ada@site.test", password: "first-password" });
  assert.ok(!("password" in made.data));
  await refused(400, "POST", "/api/website_user", { email: "short@site.test", password: "short" });
  const row = (await ok("POST", "/api/website_user/query", {})).data[0];
  assert.ok(!("password" in row), JSON.stringify(row));
  for (const q of [{ where: { password: { _like: "scrypt%" } } }, { orderBy: { password: "asc" } }, { select: ["password"] }]) {
    const r = await call("POST", "/api/website_user/query", q);
    assert.ok(r.status >= 400 || !JSON.stringify(r.json).includes("scrypt"), JSON.stringify(r.json));
    if (!("select" in q)) assert.ok(r.status >= 400);
  }
  const stored = async () => {
    const db = await openDatabase(database);
    try {
      return (await db.getOne("SELECT password FROM website_user WHERE id = ?", [made.data.id]))!.password as string;
    } finally {
      await db.close();
    }
  };
  const hash = await stored();
  assert.match(hash, /^scrypt\$/);
  await ok("PATCH", `/api/website_user/${made.data.id}`, { email: "ada@site.test", password: "" });
  assert.equal(await stored(), hash, "an empty password keeps the current one");
  for (const [path, what] of [[`/system/revisions/website_user/${made.data.id}`, "revisions"], ["/openapi.json", "openapi"]]) assert.ok(!JSON.stringify(await ok("GET", path)).includes("scrypt$"), what);

  const key = "key:" + (await ok("POST", "/system/api-keys", { name: "site", scopes: { website_user: ["read"] } })).key;
  const verify = (password: string, email = "ada@site.test", auth = key) => call("POST", "/api/website_user/verify", { where: { email }, password }, auth);
  const good = await verify("first-password");
  assert.equal(good.status, 200);
  assert.equal(good.json.data.email, "ada@site.test");
  assert.ok(!("password" in good.json.data));
  const wrong = await verify("nope-nope-nope");
  const unknown = await verify("nope-nope-nope", "nobody@site.test");
  assert.deepEqual([wrong.status, wrong.json], [401, unknown.json]);
  assert.equal((await verify("first-password", undefined, "")).status, 401);
  for (let i = 0; i < 10; i++) await verify("nope-nope-nope");
  assert.equal((await verify("first-password")).status, 429, "locked after ten wrong tries");
});

test("API keys: drafts, publish and media are given on purpose", async () => {
  const key = async (scopes: any) => "key:" + (await ok("POST", "/system/api-keys", { name: JSON.stringify(scopes).slice(0, 40), scopes })).key;
  const draft = (await ok("POST", "/api/posts", { title: "Waiting" })).data;
  assert.equal(draft._status, "draft");
  const everything = await key({ "*": ["*"] });
  const drafts = await key({ posts: ["read", "drafts"] });
  const publisher = await key({ posts: ["read", "update", "publish"] });
  assert.equal((await ok("POST", "/api/posts/query", {}, everything)).data.length, 0);
  assert.equal((await ok("POST", "/api/posts/query", {}, drafts)).data.length, 1);
  await refused(403, "POST", `/api/posts/${draft.id}/publish`, {}, everything);
  await ok("POST", `/api/posts/${draft.id}/publish`, {}, publisher);
  assert.equal((await ok("POST", "/api/posts/query", {}, everything)).data.length, 1);

  const form = () => {
    const f = new FormData();
    f.append("file", new Blob(["hello"], { type: "text/plain" }), "note.txt");
    return f;
  };
  await refused(403, "POST", "/media", form(), everything);
  await refused(401, "POST", "/media", form(), "");
  const media = await key({ _media: ["read", "create"] });
  const [file] = await ok("POST", "/media", form(), media);
  assert.equal((await ok("GET", "/media", undefined, media)).length ?? 1, 1);
  await refused(403, "DELETE", `/media/${file.id}`, undefined, media);
  assert.equal((await call("GET", file.url, undefined, "")).json, "hello");
  await refused(403, "GET", "/system/media", undefined, media);
});

test("panel address: page, and every API under one path", async () => {
  assert.equal((await ok("GET", "/stingray/_/system/models")).models.length > 0, true);
  assert.equal((await call("GET", "/stingray/_/health", undefined, "")).status, 200);
  await refused(401, "GET", "/stingray/_/system/users", undefined, "");
  assert.equal((await call("GET", "/admin", undefined, "")).status, 404);
  assert.equal((await call("POST", "/auth/register", { email: "x@y.test", password: "long-password-1" }, "")).status, 404);
});

test("storage and OAuth secrets: encrypted, not sent back, old clear ones sealed at start", async () => {
  await ok("PUT", "/system/settings/storage", { driver: "local", s3: { endpoint: "https://s3.test", bucket: "b", accessKeyId: "id", secretAccessKey: "s3-clear-secret" } });
  await ok("PUT", "/system/settings/auth", { oauthProviders: { github: { clientId: "abc", clientSecret: "oauth-clear-secret", enabled: true } } });
  // Saving again without the secret keeps it.
  await ok("PUT", "/system/settings/storage", { driver: "local", s3: { bucket: "b2", secretAccessKey: "" } });
  const seen = await ok("GET", "/system/settings");
  assert.ok(!JSON.stringify(seen).includes("clear-secret") && !JSON.stringify(seen).includes("enc:v1"));
  assert.equal(seen.settings.storage.secret.stored, true);
  assert.equal(seen.settings.auth.oauthProviders.github.secret.stored, true);
  const raw = async () => {
    const db = await openDatabase(database);
    const rows = await db.getAll<{ key: string; value: string }>("SELECT key, value FROM _sr_settings");
    return { db, rows, text: JSON.stringify(rows) };
  };
  let r = await raw();
  await r.db.close();
  assert.ok(!r.text.includes("clear-secret"));
  assert.ok(r.text.includes("enc:v1"));

  // Nothing but the server writes to D1.
  if (onD1) return;
  // As an older version left it: in clear.
  await stop();
  r = await raw();
  const storage = JSON.parse(r.rows.find((x) => x.key === "storage")!.value);
  storage.s3.secretAccessKey = "old-clear-secret";
  await r.db.run("UPDATE _sr_settings SET value = ? WHERE key = 'storage'", [JSON.stringify(storage)]);
  await r.db.close();
  await start();
  r = await raw();
  await r.db.close();
  assert.ok(!r.text.includes("old-clear-secret"));
  assert.match(log, /encrypted in the settings: storage key/);
});
