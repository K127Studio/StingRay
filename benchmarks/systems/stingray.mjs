// Stingray: models and key made through its own API, revisions off, its cache and text index as asked.
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";

const KEY = "sr_bench-only-key-0123456789abcdef";
export const name = "Stingray";
export const pkg = "stingray-cms";
export const install = ["npm", "install", process.env.STINGRAY_PACKAGE ?? "stingray-cms@latest", "--no-audit", "--no-fund"];
const admin = { email: "admin@example.com", password: "bench-only-password" };
export const env = (port, postgres) => ({ STINGRAY_PORT: port, STINGRAY_DB: postgres ?? "data.db", STINGRAY_APP_REGISTRIES: "none", STINGRAY_ENV: "development", JWT_SECRET: "bench-secret-0123456789abcdef0123456789", ADMIN_EMAIL: admin.email, ADMIN_PASSWORD: admin.password, PUBLIC_URL: `http://127.0.0.1:${port}` });
export const start = ["node_modules/stingray-cms/bin/stingray.js", "start"];
export const health = "/health";
export const dbFile = (dir) => join(dir, "data.db");
export const headers = () => ({ "x-api-key": KEY });

const text = (name, more) => ({ name, type: "string", ...more });
const save = (call, as, cache, name, fields, relations = []) => call("PUT", `/system/models/${name}`, { model: { name, fields, relations, timestamps: false, revisions: false, cache: { enabled: cache, ttl: 3600 }, pagination: { countTotal: "onRequest" } } }, as);
/** The models, with Stingray's cache and its text index on the title on or off. */
export async function configure(call, { cache = false, text: indexed = false } = {}) {
  const { accessToken } = await call("POST", "/auth/login", admin, {});
  const as = { authorization: `Bearer ${accessToken}` };
  const model = (...args) => save(call, as, cache, ...args);
  const authors = (relations) => model("author", [text("name")], relations);
  if (!(await call("GET", "/system/models", undefined, as)).models?.some((m) => m.name === "author")) await authors();
  await model("tag", [text("name")]);
  await model("post", [text("title", { textIndex: indexed }), text("slug"), text("category"), { name: "views", type: "integer" }, { name: "body", type: "text" }, { name: "published", type: "datetime" }],
    [{ name: "author", type: "belongsTo", target: "author" }, { name: "tags", type: "manyToMany", target: "tag" }]);
  await authors([{ name: "posts", type: "hasMany", target: "post", foreignKey: "author_id" }]);
}

export async function prepare(dir, { serve }) {
  for (const end of ["", "-wal", "-shm"]) rmSync(dbFile(dir) + end, { force: true });
  await serve((call) => configure(call));
}
/** The text index is made once the records are there. */
export const finish = (serve) => serve((call) => configure(call, { text: true }));

export function seed(db, { authors, tags, posts, links }) {
  db.prepare("INSERT INTO _sr_api_keys (name, prefix, key_hash, scopes, ip_whitelist, rate_limit, created_at) VALUES ('bench', 'sr_bench', ?, ?, '[]', ?, '2026-01-01')")
    .run(createHash("sha256").update(KEY).digest("hex"), JSON.stringify({ "*": ["read", "create", "update", "delete"] }), JSON.stringify({ windowMs: 60000, max: 1e9 }));
  const author = db.prepare("INSERT INTO author (id, name) VALUES (?, ?)");
  for (const a of authors) author.run(a.id, a.name);
  const tag = db.prepare("INSERT INTO tag (id, name) VALUES (?, ?)");
  for (const t of tags) tag.run(t.id, t.name);
  const post = db.prepare("INSERT INTO post (id, title, slug, category, views, body, published, author_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  for (const p of posts) post.run(p.id, p.title, p.slug, p.category, p.views, p.body, p.published, p.author);
  const link = db.prepare("INSERT INTO post_tag_links (post_id, tag_id) VALUES (?, ?)");
  for (const [p, t] of links) link.run(p, t);
}
export const columns = { posts: "post", slug: "slug", category: "category", published: "published" };

const select = ["title", "slug", "category", "views", "published"];
const post = (path, body) => ({ method: "POST", path, body });
const list = (rest) => post("/api/post/query", { select, limit: 25, orderBy: { published: "desc" }, ...rest });
export const requests = {
  byId: (id) => ({ path: `/api/post/${id}` }),
  bySlug: (slug) => post("/api/post/query", { where: { slug }, limit: 1 }),
  newest: () => list({}),
  category: (category) => list({ where: { category } }),
  withRelations: (page) => list({ offset: (page - 1) * 25, include: { author: { select: ["name"] }, tags: { select: ["name"] } } }),
  byTag: (id) => list({ where: { tags: { id } } }),
  contains: (word) => list({ where: { title: { _contains: word } } }),
  authorsWithPosts: (page) => post("/api/author/query", { limit: 10, offset: (page - 1) * 10, orderBy: { id: "asc" }, include: { posts: { select: ["title"], limit: 5, orderBy: { id: "asc" } } } }),
  create: ({ author, ...p }) => post("/api/post", { ...p, author_id: author }),
  update: (id, data) => ({ method: "PATCH", path: `/api/post/${id}`, body: data }),
};
export const rows = (json) => (Array.isArray(json.data) ? json.data : [json.data]);
export const authorOf = (row) => row.author?.name;
export const tagsOf = (row) => row.tags.map((t) => t.name);
