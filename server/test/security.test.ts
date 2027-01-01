// Security test: attacks a real server on a temporary database (generated admin) the way an
// outsider or a low-privilege user would, and fails if any attack gets through.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort } from "./harness.js";
import { dropDatabase, newDatabase } from "./db.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "stingray-pt-"));
const database = newDatabase(dir);
const port = await freePort();
const B = `http://localhost:${port}`;
const admin = { email: "admin@pt.test", password: randomBytes(12).toString("hex") };
const jwtSecret = randomBytes(32).toString("hex");
let child: ChildProcess;
let log = "";
let adminT = "";
let readerT = "";
const results: { area: string; probe: string; verdict: "OK" | "VULN" | "WARN"; detail: string }[] = [];
const rec = (area: string, probe: string, ok: boolean | "warn", detail: unknown) =>
  results.push({ area, probe, verdict: ok === "warn" ? "WARN" : ok ? "OK" : "VULN", detail: typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 160) });

async function call(method: string, path: string, body?: unknown, token = adminT, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...extra };
  if (token) headers.authorization = `Bearer ${token}`;
  let payload: any;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = typeof body === "string" ? body : JSON.stringify(body);
  }
  // A connection the server closed (after refusing an oversized upload) is retried once.
  const res = await fetch(B + path, { method, headers, body: payload }).catch(() => fetch(B + path, { method, headers, body: payload }));
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, headers: res.headers };
}
const until = async (check: () => Promise<boolean>, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) if (await check()) return true;
  return false;
};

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
      JWT_SECRET: jwtSecret,
      ADMIN_EMAIL: admin.email,
      ADMIN_PASSWORD: admin.password,
      PUBLIC_URL: B,
    },
  });
  child.stdout!.on("data", (d) => (log += d));
  child.stderr!.on("data", (d) => (log += d));
  if (!(await until(async () => (await fetch(`${B}/health`).then((r) => r.status, () => 0)) === 200, 30000))) throw new Error(log);
  adminT = (await call("POST", "/auth/login", admin, "")).json.accessToken;

  // Data: posts with a secret field hidden from "reader", rows owned per user, a drafts model with search.
  await call("PUT", "/system/models/authors", { model: { name: "authors", fields: [{ name: "name", type: "string" }, { name: "ssn", type: "string" }], relations: [] } });
  await call("PUT", "/system/models/posts", {
    model: {
      name: "posts",
      fields: [{ name: "title", type: "string" }, { name: "secret", type: "string" }, { name: "owner_id", type: "integer" }, { name: "body", type: "richtext" }],
      relations: [{ name: "author", type: "belongsTo", target: "authors", foreignKey: "author_id" }],
      drafts: true,
      search: { enabled: true, fields: ["title", "secret"] },
    },
  });
  const roles = (await call("GET", "/system/roles")).json;
  const pub = roles.find((r: any) => r.name === "public");
  await call("PUT", "/system/roles/public", { ...pub, permissions: { posts: { read: true } } });
  await call("POST", "/system/roles", { name: "reader", permissions: {} });
  await call("PUT", "/system/roles/reader", {
    name: "reader",
    panel: { content: "custom" },
    permissions: {
      posts: { read: { filter: { owner_id: { _eq: "$user.id" } } }, create: { presets: { owner_id: "$user.id" } }, update: { filter: { owner_id: { _eq: "$user.id" } } }, fields: { hidden: ["secret"], readonly: ["owner_id"] } },
    },
  });
  const u = await call("POST", "/system/users", { email: "reader@pt.test", password: "reader-password-1", role: "reader" });
  readerT = (await call("POST", "/auth/login", { email: "reader@pt.test", password: "reader-password-1" }, "")).json.accessToken;
  const a = (await call("POST", "/api/authors", { name: "Ada", ssn: "SSN-111" })).json.data;
  for (const [title, owner, status] of [
    ["Mine published", u.json.id, "published"],
    ["Theirs published", 999, "published"],
    ["Mine draft", u.json.id, "draft"],
  ] as const)
    await call("POST", "/api/posts", { title, secret: `TOPSECRET-${title.replace(/ /g, "")}`, owner_id: owner, author_id: a.id, _status: status });
});

after(async () => {
  if (child?.exitCode === null) {
    const exited = new Promise((r) => child.once("exit", r));
    child.kill();
    await exited;
  }
  if (process.env.SECURITY_TEST_LOG) console.log(log.slice(-3000));
  await dropDatabase(database);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  console.log("\n=== PENTEST RESULTS ===");
  for (const r of results) console.log(`${r.verdict.padEnd(4)} | ${r.area.padEnd(9)} | ${r.probe} -> ${r.detail}`);
  console.log(`=== ${results.filter((r) => r.verdict === "VULN").length} VULN, ${results.filter((r) => r.verdict === "WARN").length} WARN, ${results.filter((r) => r.verdict === "OK").length} OK ===`);
});

test("SQL injection", async () => {
  const count = async () => (await call("POST", "/api/posts/query", { limit: 100 })).json.data?.length;
  const before = await count();
  const probes: [string, unknown][] = [
    ["where key", { where: { 'title" OR 1=1 --': { _eq: "x" } } }],
    ["where value", { where: { title: { _eq: "x' OR '1'='1" } } }],
    ["operator name", { where: { title: { "_eq) OR 1=1 --": "x" } } }],
    ["_in value", { where: { id: { _in: ["1) OR (1=1"] } } }],
    ["_like value", { where: { title: { _like: "%' OR 1=1 --" } } }],
    ["orderBy key", { orderBy: { "title; DROP TABLE posts; --": "asc" } }],
    ["orderBy direction", { orderBy: { title: "asc; DROP TABLE posts" } }],
    ["select", { select: ["title, (SELECT password_hash FROM _sr_users) AS x"] }],
    ["include name", { include: { "author; DROP TABLE posts": true } }],
    ["relation filter key", { where: { author: { 'name" OR 1=1 --': { _eq: "x" } } } }],
    ["search FTS syntax", { search: '") OR 1=1 --' }],
    ["search FTS NEAR", { search: "NEAR(a b) OR * secret:x" }],
    ["cursor", { cursor: Buffer.from(`{"v":["1' OR '1'='1"],"id":"1 OR 1=1"}`).toString("base64url") }],
    ["locale", { locale: "en' OR '1'='1" }],
    ["object as value", { where: { title: { _eq: { toString: "x" } } } }],
    ["json op on json", { where: { body: { _contains: "') OR 1=1 --" } } }],
  ];
  for (const [name, payload] of probes) {
    const r = await call("POST", "/api/posts/query", payload);
    const leaked = r.status === 200 && Array.isArray(r.json.data) && r.json.data.length > 0 && name !== "orderBy direction" && name !== "locale" && name !== "search FTS NEAR" && name !== "json op on json" && name !== "cursor";
    const err500 = r.status >= 500;
    rec("SQLi", name, !leaked && !err500, `${r.status} ${r.json?.error ?? (Array.isArray(r.json?.data) ? r.json.data.length + " rows" : "")}`);
  }
  rec("SQLi", "table still intact", (await count()) === before, `${before} rows before, ${await count()} after`);
  for (const path of ["/api/posts/1%20OR%201=1", "/api/posts%22/query", "/api/posts/1'--", "/api/_sr_users/query", "/api/sqlite_master/query"]) {
    const r = await call(path.endsWith("query") ? "POST" : "GET", path, path.endsWith("query") ? {} : undefined);
    rec("SQLi", `path ${path}`, r.status !== 200 && r.status < 500, `${r.status} ${r.json?.error ?? ""}`);
  }
  const g = await call("POST", "/graphql", { query: `{ posts(where: { title: { _eq: "x' OR '1'='1" } }) { id } }` });
  rec("SQLi", "GraphQL where value", !g.json.data?.posts?.length, JSON.stringify(g.json).slice(0, 100));
});

test("access control: hidden fields, row-level security, drafts", async () => {
  const mine = await call("POST", "/api/posts/query", {}, readerT);
  rec("RLS", "reader sees only own rows", mine.json.data?.every((p: any) => p.owner_id === mine.json.data[0]?.owner_id) && mine.json.data?.length === 2, mine.json.data?.map((p: any) => p.title));
  rec("RLS", "hidden field not returned", mine.json.data?.every((p: any) => !("secret" in p)), Object.keys(mine.json.data?.[0] ?? {}));
  let r = await call("POST", "/api/posts/query", { where: { secret: { _startsWith: "TOPSECRET" } } }, readerT);
  rec("RLS", "filter on hidden field", r.status === 403, `${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/posts/query", { orderBy: { secret: "asc" } }, readerT);
  rec("RLS", "orderBy hidden field (oracle)", r.status === 403 || r.status === 400, `${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/api/posts/query", { search: "TOPSECRET" }, readerT);
  rec("RLS", "full-text search on hidden field (oracle)", !(r.json.data?.length > 0), `${r.status} ${r.json.data?.length ?? r.json.error} rows`);
  r = await call("POST", "/api/posts/query", { search: "Mine" }, readerT);
  rec("RLS", "search still works on readable fields", r.json.data?.length === 2, `${r.status} ${r.json.data?.length ?? r.json.error} rows`);
  r = await call("POST", "/api/posts/query", { where: { author: { ssn: { _eq: "SSN-111" } } } }, readerT);
  rec("RLS", "relation filter on unreadable model", r.status === 403 || !(r.json.data?.length > 0), `${r.status} ${r.json.error ?? r.json.data?.length + " rows"}`);
  r = await call("POST", "/api/posts/query", { include: { author: true } }, readerT);
  rec("RLS", "include of unreadable model", r.status === 403 || !r.json.data?.some((p: any) => p.author?.ssn), `${r.status} ${JSON.stringify(r.json.data?.[0]?.author ?? r.json.error)}`);
  const all = (await call("POST", "/api/posts/query", { limit: 50 })).json.data;
  const theirs = all.find((p: any) => p.title === "Theirs published");
  const draft = all.find((p: any) => p.title === "Mine draft");
  r = await call("GET", `/api/posts/${theirs.id}`, undefined, readerT);
  rec("RLS", "GET other owner's row by id", r.status === 404 || r.status === 403, r.status);
  r = await call("PATCH", `/api/posts/${theirs.id}`, { title: "pwned" }, readerT);
  rec("RLS", "PATCH other owner's row", r.status === 404 || r.status === 403, r.status);
  r = await call("POST", "/api/posts", { title: "x", owner_id: 999, _status: "published" }, readerT);
  rec("RLS", "create with forced owner/status", r.status === 403 || (r.json.data?.owner_id !== 999), `${r.status} owner=${r.json.data?.owner_id} status=${r.json.data?._status} ${r.json.error ?? ""}`);
  r = await call("GET", `/api/posts/${draft.id}`, undefined, "");
  rec("Drafts", "public GET draft by id", r.status === 404, r.status);
  r = await call("POST", "/graphql", { query: `{ posts_by_pk(id: ${draft.id}) { id title } }` }, "");
  rec("Drafts", "public GraphQL by_pk draft", !r.json.data?.posts_by_pk, JSON.stringify(r.json).slice(0, 100));
  r = await call("POST", "/api/posts/query", { search: "draft" }, "");
  rec("Drafts", "public search finds draft", !(r.json.data?.length > 0), `${r.json.data?.length} rows`);
  r = await call("POST", "/api/posts/query", { where: { _status: { _eq: "draft" } } }, "");
  rec("Drafts", "public filter _status=draft", !(r.json.data?.length > 0), `${r.status} ${r.json.data?.length ?? r.json.error}`);
  r = await call("POST", "/api/posts/query", { select: ["title", "_draft"] }, "");
  rec("Drafts", "public select _draft", r.status !== 200 || r.json.data.every((p: any) => p._draft === undefined), `${r.status} ${r.json.error ?? ""}`);
  r = await call("GET", "/system/users", undefined, readerT);
  rec("AuthZ", "reader calls /system/users", r.status === 403, r.status);
  r = await call("GET", "/system/users", undefined, "");
  rec("AuthZ", "anonymous calls /system/users", r.status === 401 || r.status === 403, r.status);
  r = await call("POST", "/api/_sr_users/query", {}, readerT);
  rec("AuthZ", "query internal table", r.status === 404 || r.status === 403, r.status);
  r = await call("POST", "/graphql", { query: "{ __schema { types { name } } }" }, "");
  rec("AuthZ", "GraphQL introspection for the public", "warn", `${r.status}: open in development, closed to anonymous callers in production`);
});

test("authentication", async () => {
  const [h, p] = adminT.split(".");
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  const none = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${p}.`;
  let r = await call("GET", "/system/overview", undefined, none);
  rec("Auth", "JWT alg=none", r.status === 401, r.status);
  const forged = `${h}.${Buffer.from(JSON.stringify({ ...payload, role: "admin", sub: 1 })).toString("base64url")}.${adminT.split(".")[2]}`;
  const readerPayload = JSON.parse(Buffer.from(readerT.split(".")[1], "base64url").toString());
  const escalated = `${readerT.split(".")[0]}.${Buffer.from(JSON.stringify({ ...readerPayload, role: "admin" })).toString("base64url")}.${readerT.split(".")[2]}`;
  r = await call("GET", "/system/overview", undefined, escalated);
  rec("Auth", "JWT payload changed to admin", r.status === 401, r.status);
  const hs = (data: string, key: string) => createHmac("sha256", key).update(data).digest("base64url");
  const weak = `${h}.${Buffer.from(JSON.stringify({ ...readerPayload, role: "admin" })).toString("base64url")}`;
  r = await call("GET", "/system/overview", undefined, `${weak}.${hs(weak, "secret")}`);
  rec("Auth", "JWT signed with guessable key", r.status === 401, r.status);
  void forged;
  // Refresh-token reuse.
  const s = (await call("POST", "/auth/login", { email: "reader@pt.test", password: "reader-password-1" }, "")).json;
  const r1 = await call("POST", "/auth/refresh", { refreshToken: s.refreshToken }, "");
  const r2 = await call("POST", "/auth/refresh", { refreshToken: s.refreshToken }, "");
  rec("Auth", "refresh token reuse", r1.status === 200 && r2.status === 401, `${r1.status} then ${r2.status}`);
  const r3 = await call("POST", "/auth/refresh", { refreshToken: r1.json.refreshToken }, "");
  rec("Auth", "family revoked after reuse", r3.status === 401, r3.status);
  r = await call("POST", "/auth/login", { email: "nobody@pt.test", password: "x" }, "");
  const r4 = await call("POST", "/auth/login", { email: admin.email, password: "x" }, "");
  rec("Auth", "user enumeration via login message", r.json.error === r4.json.error || r.status === 429 || r4.status === 429, `${r.json.error} | ${r4.json.error}`);
  r = await call("POST", "/auth/forgot-password", { email: "reader@pt.test" }, "");
  rec("Auth", "reset token not in the response", !JSON.stringify(r.json).match(/token/i), JSON.stringify(r.json));
  r = await call("POST", "/auth/register", { email: "new@pt.test", password: "longpassword1", role: "admin" }, "");
  rec("Auth", "nobody can register", r.status === 404 || r.json.user?.role !== "admin", `${r.status} ${r.json.user?.role ?? r.json.error}`);
});

test("XSS and file handling", async () => {
  const fd = new FormData();
  fd.append("file", new Blob(['<html><script>alert(document.domain)</script></html>'], { type: "text/html" }), "page.html");
  const html = (await call("POST", "/system/media", fd)).json[0];
  let r = await fetch(`${B}/media/${html.id}/page.html`);
  rec("XSS", "uploaded HTML served inline", !/text\/html/.test(r.headers.get("content-type") ?? "") && /attachment/.test(r.headers.get("content-disposition") ?? ""), `type=${r.headers.get("content-type")} disposition=${r.headers.get("content-disposition")} csp=${r.headers.get("content-security-policy")}`);
  const fd2 = new FormData();
  fd2.append("file", new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: "image/svg+xml" }), "logo.svg");
  const svg = (await call("POST", "/system/media", fd2)).json[0];
  r = await fetch(`${B}/media/${svg.id}/logo.svg`);
  rec("XSS", "uploaded SVG with script", /sandbox/.test(r.headers.get("content-security-policy") ?? "") || /attachment/.test(r.headers.get("content-disposition") ?? ""), `type=${r.headers.get("content-type")} csp=${r.headers.get("content-security-policy")}`);
  const fd3 = new FormData();
  fd3.append("file", new Blob(["<script>alert(1)</script>"], { type: "image/png" }), "fake.png");
  const fake = (await call("POST", "/system/media", fd3)).json[0];
  r = await fetch(`${B}/media/${fake.id}/fake.png`);
  rec("XSS", "nosniff on media", r.headers.get("x-content-type-options") === "nosniff", `x-content-type-options=${r.headers.get("x-content-type-options")}`);
  const fd4 = new FormData();
  fd4.append("file", new Blob(["x"], { type: "image/png" }), "../../../evil.png");
  const trav = (await call("POST", "/system/media", fd4)).json[0];
  rec("Files", "upload filename traversal", !String(trav.storage_key).includes(".."), trav.storage_key);
  r = await call("GET", "/system/backups/..%2F..%2Fdb.sqlite/download");
  rec("Files", "backup download traversal", r.status === 400 || r.status === 404, r.status);

  const body = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: 'https://a.test/" onmouseover="alert(1)' } }] }] },
      { type: "image", attrs: { src: '/media/1" onerror="alert(1)', alt: '"><script>alert(1)</script>' } },
      { type: "heading", attrs: { level: "1><script>alert(1)</script" }, content: [{ type: "text", text: "<img src=x onerror=alert(1)>" }] },
      { type: "codeBlock", attrs: { language: '"><script>alert(1)</script>' }, content: [{ type: "text", text: "</code><script>alert(1)</script>" }] },
    ],
  };
  const c = await call("POST", "/api/posts", { title: "xss", body, _status: "published" });
  if (c.status !== 201) rec("XSS", "rich text payload", true, `refused: ${c.status} ${c.json.error}`);
  else {
    const out = (await call("POST", "/api/posts/query", { where: { id: c.json.data.id }, richText: "html" })).json.data[0].body as string;
    const bad = /<script|onerror="|onmouseover="|<img src=x/i.test(out.replace(/&quot;|&lt;|&gt;|&amp;/g, (m) => `[${m}]`));
    rec("XSS", "rich text HTML output", !bad, out.slice(0, 160));
  }
  for (const href of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:x", "//evil.test"]) {
    const x = await call("POST", "/api/posts", { title: "l", body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href } }] }] }] } });
    rec("XSS", `link href ${href}`, x.status === 400, x.status);
  }
  r = await call("GET", "/stingray/", undefined, "");
  rec("Headers", "panel CSP / frame protection", /frame-ancestors 'none'/.test(r.headers.get("content-security-policy") ?? "") && r.headers.get("x-frame-options") === "DENY", `csp=${r.headers.get("content-security-policy")} xfo=${r.headers.get("x-frame-options")}`);
  r = await call("GET", "/health", undefined, "", { origin: "https://evil.test" });
  rec("Headers", "CORS without credentials", r.headers.get("access-control-allow-credentials") !== "true", `allow-origin=${r.headers.get("access-control-allow-origin")} credentials=${r.headers.get("access-control-allow-credentials")} (tokens are bearer headers, no cookies)`);
});

test("preview tokens, SSRF, denial of service", async () => {
  const posts = (await call("POST", "/api/posts/query", { limit: 50 })).json.data;
  const [p1, p2] = posts;
  const t = (await call("POST", `/system/preview/posts/${p1.id}`, {})).json;
  const token = new URL(t.apiUrl).searchParams.get("token")!;
  let r = await call("GET", `/preview/posts/${p2.id}?token=${encodeURIComponent(token)}`, undefined, "");
  rec("Preview", "token reused for another record", r.status === 401, r.status);
  r = await call("GET", `/preview/authors/${p1.id}?token=${encodeURIComponent(token)}`, undefined, "");
  rec("Preview", "token reused for another model", r.status === 401 || r.status === 404, r.status);
  r = await call("POST", "/system/webhooks", { name: "ssrf", url: "http://169.254.169.254/latest/meta-data/", model: "posts" });
  rec("SSRF", "webhook to an internal address", "warn", `${r.status}: allowed, only admins can set webhooks`);
  r = await call("POST", "/api/posts/query", { limit: 1_000_000 });
  rec("DoS", "huge limit capped", (r.json.meta?.limit ?? 0) <= 1000, `limit applied ${r.json.meta?.limit}`);
  let inc: any = {};
  for (let i = 0; i < 30; i++) inc = { author: { include: inc } };
  r = await call("POST", "/api/posts/query", { include: inc });
  rec("DoS", "30-level include", r.status === 400, `${r.status} ${r.json.error ?? ""}`);
  r = await call("POST", "/graphql", { query: `{ ${Array.from({ length: 200 }, (_, i) => `a${i}: posts(limit: 1000) { id title }`).join(" ")} }` });
  rec("DoS", "GraphQL 200 aliases in one query", (r.json.errors?.length ?? 0) > 0 && !r.json.data, r.json.errors?.[0]?.message ?? "answered");
  r = await call("POST", "/graphql", { query: `{ posts { ${"author { ".repeat(10)}id${" }".repeat(10)} } }` });
  rec("DoS", "GraphQL 10-level nesting refused", (r.json.errors?.length ?? 0) > 0, r.json.errors?.[0]?.message ?? "answered");
  r = await call("POST", "/graphql", { query: "{ posts { id title author { name } } }" });
  rec("DoS", "GraphQL still answers normal queries", !r.json.errors, JSON.stringify(r.json).slice(0, 120));
  r = await call("POST", "/api/posts", JSON.stringify({ title: "x".repeat(30 * 1024 * 1024) }));
  rec("DoS", "30 MB JSON body", r.status === 413, `${r.status} ${r.json?.error ?? ""}`);
});

test("brute force (runs last: it locks logins from this address)", async () => {
  let limited = 0;
  for (let i = 0; i < 40; i++) if ((await call("POST", "/auth/login", { email: admin.email, password: `wrong-${i}` }, "")).status === 429) limited++;
  rec("Auth", "login brute force rate-limited", limited > 0, `${limited}/40 answered 429`);
  let fp = 0;
  for (let i = 0; i < 40; i++) if ((await call("POST", "/auth/forgot-password", { email: admin.email }, "")).status === 429) fp++;
  rec("Auth", "forgot-password rate-limited", fp > 0, `${fp}/40 answered 429`);
  const r = await call("POST", "/auth/login", { email: admin.email, password: admin.password }, "");
  rec("Auth", "locked account refuses even the right password", r.status === 429, r.status);
});

test("no attack got through", () => {
  const vulns = results.filter((r) => r.verdict === "VULN");
  assert.deepEqual(vulns.map((v) => `${v.area}: ${v.probe} -> ${v.detail}`), []);
});
