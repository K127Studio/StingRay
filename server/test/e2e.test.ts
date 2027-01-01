import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { freePort } from "./harness.js";
import { dropDatabase, newDatabase } from "./db.js";

/**
 * End-to-end: a real server on its own temporary database, media folder and migrations, with an
 * admin created for this run. Covers drafts and publishing, review, preview, rich text, search,
 * validation, conditional fields, singletons, locks, comments, automations, media folders, focal
 * crops, replace, invitations, webhooks on publish and backups (database, media, both).
 */

const root = fileURLToPath(new URL("../..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "stingray-e2e-"));
const database = newDatabase(dir);
const port = await freePort();
const B = `http://localhost:${port}`;
const admin = { email: "admin@e2e.test", password: randomBytes(12).toString("hex") };
let child: ChildProcess;
let log = "";
let token = "";

async function call(method: string, path: string, body?: unknown, auth = true): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (auth && token) headers.authorization = `Bearer ${token}`;
  let payload: any;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(B + path, { method, headers, body: payload });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => Promise<boolean>, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) if (await check()) return true;
  return false;
}

before(async () => {
  for (const d of ["media", "migrations", "extensions"]) mkdirSync(join(dir, d), { recursive: true });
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
      STINGRAY_SCHEDULER_INTERVAL_MS: "300",
      JWT_SECRET: randomBytes(32).toString("hex"),
      ADMIN_EMAIL: admin.email,
      ADMIN_PASSWORD: admin.password,
      PUBLIC_URL: B,
    },
  });
  child.stdout!.on("data", (d) => (log += d));
  child.stderr!.on("data", (d) => (log += d));
  assert.ok(await until(async () => (await fetch(`${B}/openapi.json`).then((r) => r.status, () => 0)) === 200, 30000), log);
  token = (await call("POST", "/auth/login", admin, false)).json.accessToken;
  assert.ok(token, "admin login");
});

after(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((r) => child.once("exit", r));
    child.kill();
    await exited;
  }
  await dropDatabase(database);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const doc = (text: string, bold = false) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text, ...(bold ? { marks: [{ type: "bold" }] } : {}) }] }] });

test("drafts, review, preview, rich text, search, validation, conditions", async () => {
  const model = {
    name: "articles",
    fields: [
      { name: "title", type: "string", required: true, validation: { minLength: 3, maxLength: 80 } },
      { name: "slug", type: "string", validation: { format: "slug" } },
      { name: "body", type: "richtext" },
      { name: "kind", type: "enum", enumValues: ["news", "event"] },
      { name: "event_date", type: "date", required: true, condition: { field: "kind", op: "eq", value: "event" } },
      { name: "views", type: "integer", validation: { min: 0 } },
    ],
    relations: [],
    drafts: true,
    workflow: { enabled: true, publishRoles: [] },
    search: { enabled: true, fields: ["title", "body"] },
    previewUrl: "https://example.com/blog/{slug}?preview={token}",
  };
  assert.equal((await call("PUT", "/system/models/articles", { model })).status, 200);
  const roles = (await call("GET", "/system/roles")).json;
  const pub = roles.find((r: any) => r.name === "public");
  await call("PUT", "/system/roles/public", { ...pub, permissions: { ...pub.permissions, articles: { read: true } } });

  let r = await call("POST", "/api/articles", { title: "ab" });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /at least 3/);
  assert.equal((await call("POST", "/api/articles", { title: "Hello", slug: "Not A Slug" })).status, 400);
  assert.equal((await call("POST", "/api/articles", { title: "Hello", views: -1 })).status, 400);
  r = await call("POST", "/api/articles", { title: "Party night", kind: "event" });
  assert.equal(r.status, 400, "conditional field required while its condition holds");
  assert.match(r.json.error, /event_date/);
  assert.equal((await call("POST", "/api/articles", { title: "Plain news", kind: "news" })).status, 201);

  r = await call("POST", "/api/articles", { title: "Stingray launches rich text", slug: "stingray-rich-text", kind: "news", body: doc("Manta rays glide <safely>", true) });
  assert.equal(r.status, 201);
  assert.equal(r.json.data._status, "draft");
  const id = r.json.data.id;
  assert.equal((await call("POST", "/api/articles", { title: "Bad", body: { type: "doc", content: [{ type: "script" }] } })).status, 400);

  assert.equal((await call("POST", "/api/articles/query", {}, false)).json.data.length, 0, "public sees no drafts");
  r = await call("POST", "/api/articles/query", { richText: "html", where: { id } });
  assert.equal(r.json.data[0].body, "<p><strong>Manta rays glide &lt;safely&gt;</strong></p>");

  r = await call("POST", "/api/articles/query", { search: "mant glid" });
  assert.deepEqual(r.json.data.map((x: any) => x.id), [id]);
  assert.equal((await call("POST", "/api/articles/query", { search: 'rich" OR *' })).status, 200);
  assert.equal((await call("POST", "/api/articles/query", { search: "nothingmatches" })).json.data.length, 0);

  assert.equal((await call("POST", `/api/articles/${id}/submit`, { note: "Ready" })).json.data._status, "in_review");
  assert.ok((await call("GET", "/system/review")).json.some((x: any) => x.model === "articles" && x.id === id && x.inReview));
  assert.equal((await call("POST", `/api/articles/${id}/request-changes`, { comment: "Shorter title" })).json.data._status, "draft");
  assert.equal((await call("GET", `/system/comments/articles/${id}`)).json.length, 2);
  r = await call("POST", `/api/articles/${id}/publish`, {});
  assert.equal(r.json.data._status, "published");
  r = await call("POST", "/api/articles/query", {}, false);
  assert.equal(r.json.data.length, 1);
  assert.equal(r.json.data[0]._draft, undefined, "public never sees _draft");

  r = await call("POST", `/api/articles/${id}/draft`, { title: "Stingray launches rich text v2" });
  assert.equal(r.json.data.title, "Stingray launches rich text");
  assert.equal(r.json.data._draft.title, "Stingray launches rich text v2");
  assert.equal((await call("POST", "/api/articles/query", {}, false)).json.data[0].title, "Stingray launches rich text");

  r = await call("POST", `/system/preview/articles/${id}`, {});
  assert.ok(r.json.url.startsWith("https://example.com/blog/stingray-rich-text?preview="));
  const preview = await fetch(r.json.apiUrl).then((x) => x.json());
  assert.equal(preview.data.title, "Stingray launches rich text v2");
  assert.equal((await fetch(r.json.apiUrl.replace(/token=.{4}/, "token=0000"))).status, 401);

  r = await call("POST", `/api/articles/${id}/publish`, { at: new Date(Date.now() + 1000).toISOString() });
  assert.ok(r.json.data._publish_at);
  assert.ok(
    await until(async () => (await call("POST", "/api/articles/query", { where: { id } }, false)).json.data?.[0]?.title === "Stingray launches rich text v2"),
    "scheduled publish goes live with the draft",
  );
});

test("translations of a published record wait for publish like any other change", async () => {
  const fields = [
    { name: "title", type: "string", translatable: true },
    { name: "body", type: "richtext", translatable: true },
  ];
  const model = { name: "pages", fields, relations: [], drafts: true, i18n: { enabled: true, locales: ["en", "it", "fr"], defaultLocale: "en" } };
  assert.equal((await call("PUT", "/system/models/pages", { model })).status, 200);
  const pub = (await call("GET", "/system/roles")).json.find((r: any) => r.name === "public");
  await call("PUT", "/system/roles/public", { ...pub, permissions: { ...pub.permissions, pages: { read: true } } });
  const live = async (id: number, locale = "it") => (await call("GET", `/api/pages/${id}?locale=${locale}`, undefined, false)).json.data;
  const draft = (id: number, body: unknown) => call("POST", `/api/pages/${id}/draft`, body);
  const publish = (id: number, body = {}) => call("POST", `/api/pages/${id}/publish`, body);
  const preview = async (id: number, locale: string) => {
    const { apiUrl } = (await call("POST", `/system/preview/pages/${id}`, {})).json;
    return (await fetch(`${apiUrl}&locale=${locale}`).then((r) => r.json())).data;
  };

  const { id } = (await call("POST", "/api/pages", { title: "Hello", _translations: { it: { title: "Ciao" } } })).json.data;
  await publish(id);
  assert.equal((await live(id)).title, "Ciao");

  // Two separate saves add up, nothing is live yet, and the preview shows them.
  let r = await draft(id, { _translations: { it: { title: "Salve", body: doc("Testo") } } });
  assert.equal(r.status, 200);
  assert.equal(r.json.data._draft.__translations.it.title, "Salve");
  await draft(id, { title: "Hello v2", _translations: { fr: { title: "Bonjour" } } });
  assert.equal((await live(id)).title, "Ciao", "live translation unchanged");
  assert.equal((await live(id)).body, null);
  assert.equal((await live(id, "fr")).title, "Hello");
  assert.equal((await live(id)).__translations, undefined);
  const shown = await preview(id, "it");
  assert.equal(shown.title, "Salve");
  assert.equal(shown.__translations, undefined);
  assert.equal((await preview(id, "fr")).title, "Bonjour");
  assert.equal((await call("GET", `/system/translations/pages/${id}`)).json.it.title, "Ciao");
  assert.equal((await call("GET", `/system/translations/pages/${id}?draft=1`)).json.it.title, "Salve");

  // Bad input is refused when the draft is saved, not at publish time.
  assert.equal((await draft(id, { _translations: { it: { nope: "x" } } })).status, 400);
  assert.equal((await draft(id, { _translations: { it: { body: { type: "doc", content: [{ type: "script" }] } } } })).status, 400);

  await publish(id);
  assert.equal((await live(id)).title, "Salve");
  assert.equal((await live(id)).body.type, "doc");
  assert.equal((await live(id, "fr")).title, "Bonjour");

  // Discard drops them; clearing one falls back to the default language, in preview and live.
  await draft(id, { _translations: { it: { title: "Scartato" } } });
  await call("DELETE", `/api/pages/${id}/draft`);
  await publish(id);
  assert.equal((await live(id)).title, "Salve");
  await draft(id, { _translations: { fr: { title: "" } } });
  assert.equal((await preview(id, "fr")).title, "Hello v2");
  assert.equal((await live(id, "fr")).title, "Bonjour");

  // Scheduled publishing applies them, even if a field stopped being translatable meanwhile.
  await draft(id, { _translations: { it: { title: "Programmato", body: doc("Altro") } } });
  const narrower = { ...model, fields: [fields[0], { name: "body", type: "richtext" }] };
  assert.equal((await call("PUT", "/system/models/pages", { model: narrower })).status, 200);
  await publish(id, { at: new Date(Date.now() + 800).toISOString() });
  assert.equal((await live(id)).title, "Salve");
  assert.ok(await until(async () => (await live(id)).title === "Programmato"), "scheduled publish applies translations");
  assert.equal((await live(id, "fr")).title, "Hello v2");
});

test("edits made after unpublishing a record with pending changes are not lost", async () => {
  const { id } = (await call("POST", "/api/pages", { title: "One" })).json.data;
  await call("POST", `/api/pages/${id}/publish`, {});
  await call("POST", `/api/pages/${id}/draft`, { title: "Two", _translations: { it: { title: "Due" } } });
  await call("POST", `/api/pages/${id}/unpublish`, {});
  await call("POST", `/api/pages/${id}/draft`, { title: "Three", _translations: { it: { title: "Tre" } } });
  await call("POST", `/api/pages/${id}/publish`, {});
  assert.equal((await call("GET", `/api/pages/${id}`)).json.data.title, "Three");
  assert.equal((await call("GET", `/api/pages/${id}?locale=it`)).json.data.title, "Tre");
});

test("singletons, locks and comments", async () => {
  assert.equal((await call("PUT", "/system/models/site", { model: { name: "site", fields: [{ name: "site_name", type: "string" }], relations: [], singleton: true } })).status, 200);
  await call("PUT", "/api/site/single", { site_name: "Stingray" });
  await call("PUT", "/api/site/single", { site_name: "Stingray CMS" });
  assert.equal((await call("GET", "/api/site/single")).json.data.site_name, "Stingray CMS");
  assert.equal((await call("POST", "/api/site", { site_name: "Second" })).status, 409);

  const id = (await call("GET", "/api/site/single")).json.data.id;
  assert.equal((await call("POST", `/system/locks/site/${id}`, {})).json.locked, true);
  const c = await call("POST", `/system/comments/site/${id}`, { body: "Looks good" });
  assert.equal(c.status, 201);
  assert.equal((await call("PATCH", `/system/comments/${c.json.id}`, { resolved: true })).status, 200);
  assert.equal((await call("GET", `/system/comments/site/${id}`)).json[0].resolved, true);
  await call("DELETE", `/system/locks/site/${id}`);
  assert.equal((await call("GET", `/system/locks/site/${id}`)).json.holder, null);
});

test("automations run on events, only when their conditions hold", async () => {
  const r = await call("POST", "/system/automations", {
    name: "count views",
    trigger: { type: "event", model: "articles", events: ["create"] },
    conditions: { kind: "news" },
    actions: [{ type: "update", data: { views: 42 } }, { type: "log", message: "Created {{record.title}}" }],
  });
  assert.equal(r.status, 201);
  const a = await call("POST", "/api/articles", { title: "Automated one", kind: "news" });
  const b = await call("POST", "/api/articles", { title: "Automated event", kind: "event", event_date: "2026-12-31" });
  assert.ok(await until(async () => (await call("GET", `/api/articles/${a.json.data.id}`)).json.data?.views === 42));
  assert.equal((await call("GET", `/api/articles/${b.json.data.id}`)).json.data.views ?? null, null);
  const runs = (await call("GET", `/system/automations/${r.json.id}/runs`)).json;
  assert.equal(runs[0].status, "success");
  assert.equal(runs[0].log[1].message, "Created Automated one");
  await call("DELETE", `/system/automations/${r.json.id}`);
});

test("webhooks: publish reaches existing update webhooks", async () => {
  const hook = (await call("POST", "/system/webhooks", { name: "legacy", url: "http://127.0.0.1:9/hook", model: "articles", events: ["create", "update", "delete"] })).json;
  const only = (await call("POST", "/system/webhooks", { name: "create only", url: "http://127.0.0.1:9/hook", model: "articles", events: ["create"] })).json;
  const rec = (await call("POST", "/api/articles", { title: "Webhook test" })).json.data;
  await call("POST", `/api/articles/${rec.id}/publish`, {});
  const events = async (id: number) => {
    const d = (await call("POST", "/system/deliveries", { webhookId: id })).json;
    return (Array.isArray(d) ? d : (d.data ?? [])).map((x: any) => x.event).sort().join(",");
  };
  assert.ok(await until(async () => (await events(hook.id)) === "create,publish"), `legacy: ${await events(hook.id)}`);
  assert.equal(await events(only.id), "create");
});

test("media: folders, metadata, focal crops, replace", async () => {
  const img = await sharp({ create: { width: 400, height: 200, channels: 3, background: "#336699" } }).png().toBuffer();
  const folder = (await call("POST", "/system/media/folders", { name: "photos" })).json;
  const fd = new FormData();
  fd.append("file", new Blob([new Uint8Array(img)], { type: "image/png" }), "photo.png");
  fd.append("folder", String(folder.id));
  const media = (await call("POST", "/system/media", fd)).json[0];
  assert.equal(media.folder_id, folder.id);
  assert.equal((await call("GET", `/system/media?folder=${folder.id}`)).json.length, 1);
  const m = (await call("PATCH", `/system/media/${media.id}`, { alt: "Blue", title: "Square", caption: "A test", focal: { x: 0.9, y: 0.5 } })).json;
  assert.equal(m.focal_x, 0.9);
  const crop = await fetch(`${B}/media/${media.id}/photo.png?w=100&h=100`);
  const meta = await sharp(Buffer.from(await crop.arrayBuffer())).metadata();
  assert.equal(meta.width, 100);
  assert.equal(meta.height, 100);
  const red = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#ff0000" } }).png().toBuffer();
  const fd2 = new FormData();
  fd2.append("file", new Blob([new Uint8Array(red)], { type: "image/png" }), "red.png");
  const replaced = (await call("POST", `/system/media/${media.id}/replace`, fd2)).json;
  assert.equal(replaced.id, media.id);
  assert.equal(replaced.width, 64);
  assert.equal(replaced.alt, "Blue");
  // Deleting the folder keeps its files, moved out of it.
  await call("DELETE", `/system/media/folders/${folder.id}`);
  const all = (await call("GET", "/system/media")).json;
  assert.equal(all.find((x: any) => x.id === media.id)?.folder_id, null);
});

test("invitations", async () => {
  const r = await call("POST", "/system/users/invite", { email: "invitee@e2e.test", role: "viewer" });
  assert.equal(r.status, 201);
  assert.equal(r.json.emailed, false, "no email configured: the admin gets the link");
  const inviteToken = decodeURIComponent(r.json.link.split("token=")[1]);
  assert.equal((await call("POST", "/auth/invite", { token: inviteToken }, false)).json.email, "invitee@e2e.test");
  assert.equal((await call("POST", "/auth/accept-invite", { token: inviteToken, password: "short" }, false)).status, 400);
  assert.equal((await call("POST", "/auth/accept-invite", { token: inviteToken, password: "a-long-enough-pass" }, false)).status, 200);
  assert.equal((await call("POST", "/auth/accept-invite", { token: inviteToken, password: "a-long-enough-pass" }, false)).status, 400, "single use");
  assert.ok((await call("POST", "/auth/login", { email: "invitee@e2e.test", password: "a-long-enough-pass" }, false)).json.accessToken);
});

test("backups: database, media and both, created and restored", async () => {
  const db = (await call("POST", "/system/backups", { content: "db" })).json;
  assert.ok(db.name.endsWith(".db") && db.size > 0);
  const extra = (await call("POST", "/api/articles", { title: "Created after the backup" })).json.data;
  const restored = await call("POST", `/system/backups/${db.name}/restore`, {});
  assert.equal(restored.status, 200);
  assert.ok(restored.json.safetyBackup);
  token = (await call("POST", "/auth/login", admin, false)).json.accessToken;
  assert.equal((await call("GET", `/api/articles/${extra.id}`)).status, 404);
  assert.equal((await call("POST", "/api/articles/query", { search: "automated" })).json.data.length, 2, "search index rebuilt");
  assert.ok((await call("GET", "/system/backups")).json.backups.some((b: any) => b.name === db.name), "backup list survives restore");

  const img = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#00aa00" } }).png().toBuffer();
  const fd = new FormData();
  fd.append("file", new Blob([new Uint8Array(img)], { type: "image/png" }), "green.png");
  const media = (await call("POST", "/system/media", fd)).json[0];
  const mediaBackup = (await call("POST", "/system/backups", { content: "media" })).json;
  assert.ok(mediaBackup.name.endsWith("-media.tar.gz"));
  const full = (await call("POST", "/system/backups", { content: "both" })).json;
  assert.ok(full.name.endsWith("-full.tar.gz"));

  const file = join(dir, "media", media.storage_key);
  assert.ok(existsSync(file));
  writeFileSync(file, "broken");
  const r1 = await call("POST", `/system/backups/${mediaBackup.name}/restore`, {});
  assert.equal(r1.json.content, "media");
  assert.ok(r1.json.files >= 1);
  assert.ok(readFileSync(file).equals(img), "file restored byte for byte");

  await call("POST", "/system/media/folders", { name: "after-backup" });
  const r2 = await call("POST", `/system/backups/${full.name}/restore`, {});
  assert.equal(r2.json.content, "both");
  token = (await call("POST", "/auth/login", admin, false)).json.accessToken;
  assert.ok(!(await call("GET", "/system/media/folders")).json.some((f: any) => f.name === "after-backup"));
});
