// Directus 12: made with its own CLI and API, a static admin token, no activity log on the collections, and without
// the limiter that answers 503 when the event loop is late: it would count refusals as answers.
import { rmSync } from "node:fs";
import { join } from "node:path";

const TOKEN = "bench-static-token-0123456789";
export const name = "Directus";
export const pkg = "directus";
export const install = ["npm", "install", "directus@12.8.0", "sqlite3", "--no-audit", "--no-fund"];
export const env = (port, postgres) => ({
  HOST: "127.0.0.1", PORT: port, PUBLIC_URL: `http://127.0.0.1:${port}`, ...(postgres ? { DB_CLIENT: "pg", DB_CONNECTION_STRING: postgres } : { DB_CLIENT: "sqlite3", DB_FILENAME: "data.db" }), SECRET: "bench-secret-0123456789abcdef0123456789",
  ADMIN_EMAIL: "admin@example.com", ADMIN_PASSWORD: "bench-only-password", ADMIN_TOKEN: TOKEN, TELEMETRY: "false", LOG_LEVEL: "error", RATE_LIMITER_ENABLED: "false", PRESSURE_LIMITER_ENABLED: "false", EXTENSIONS_AUTO_RELOAD: "false",
});
const cli = "node_modules/directus/cli.js";
export const start = [cli, "start"];
export const health = "/server/ping";
export const dbFile = (dir) => join(dir, "data.db");
export const headers = () => ({ authorization: `Bearer ${TOKEN}` });

export async function prepare(dir, { exec, serve, postgres }) {
  for (const end of ["", "-wal", "-shm", "-journal"]) rmSync(dbFile(dir) + end, { force: true });
  await exec([cli, "bootstrap"], dir, env(8055, postgres));
  await serve(async (call) => {
    const id = { field: "id", type: "integer", schema: { is_primary_key: true, has_auto_increment: true } };
    const field = (field, type) => ({ field, type, schema: {}, meta: {} });
    const alias = (name, special) => ({ field: name, type: "alias", schema: null, meta: { special: [special] } });
    const collection = (collection, fields) => call("POST", "/collections", { collection, schema: {}, meta: { accountability: null }, fields: [id, ...fields] });
    await collection("authors", [field("name", "string"), alias("posts", "o2m")]);
    await collection("tags", [field("name", "string"), alias("posts", "m2m")]);
    await collection("posts", [field("title", "string"), field("slug", "string"), field("category", "string"), field("views", "integer"), field("body", "text"), field("published", "timestamp"), field("author", "integer"), alias("tags", "m2m")]);
    await collection("posts_tags", [field("posts_id", "integer"), field("tags_id", "integer")]);
    await call("POST", "/relations", { collection: "posts", field: "author", related_collection: "authors", schema: {}, meta: { one_field: "posts" } });
    await call("POST", "/relations", { collection: "posts_tags", field: "posts_id", related_collection: "posts", schema: {}, meta: { one_field: "tags", junction_field: "tags_id" } });
    await call("POST", "/relations", { collection: "posts_tags", field: "tags_id", related_collection: "tags", schema: {}, meta: { one_field: "posts", junction_field: "posts_id" } });
  });
}

export function seed(db, { authors, tags, posts, links }) {
  const author = db.prepare("INSERT INTO authors (id, name) VALUES (?, ?)");
  for (const a of authors) author.run(a.id, a.name);
  const tag = db.prepare("INSERT INTO tags (id, name) VALUES (?, ?)");
  for (const t of tags) tag.run(t.id, t.name);
  const post = db.prepare("INSERT INTO posts (id, title, slug, category, views, body, published, author) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  for (const p of posts) post.run(p.id, p.title, p.slug, p.category, p.views, p.body, Date.parse(p.published), p.author);
  const link = db.prepare("INSERT INTO posts_tags (posts_id, tags_id) VALUES (?, ?)");
  for (const [p, t] of links) link.run(p, t);
}
export const columns = { posts: "posts", slug: "slug", category: "category", published: "published", author: "author", join: ["posts_tags", "posts_id", "tags_id"] };

const LIST = "id,title,slug,category,views,published";
const q = (value) => encodeURIComponent(JSON.stringify(value));
const list = (rest) => ({ path: `/items/posts?fields=${LIST}&limit=25&sort=-published&${rest}` });
export const requests = {
  byId: (id) => ({ path: `/items/posts/${id}?fields=${LIST},body,author` }),
  bySlug: (slug) => ({ path: `/items/posts?fields=${LIST},body,author&limit=1&filter=${q({ slug: { _eq: slug } })}` }),
  newest: () => list(""),
  category: (c) => list(`filter=${q({ category: { _eq: c } })}`),
  withRelations: (page) => ({ path: `/items/posts?fields=${LIST},author.name,tags.tags_id.name&limit=25&page=${page}&sort=-published` }),
  byTag: (t) => list(`filter=${q({ tags: { tags_id: { _eq: t } } })}`),
  contains: (word) => list(`filter=${q({ title: { _contains: word } })}`),
  authorsWithPosts: (page) => ({ path: `/items/authors?fields=id,name,posts.id,posts.title&limit=10&page=${page}&sort=id&deep=${q({ posts: { _limit: 5, _sort: "id" } })}` }),
  create: (p) => ({ method: "POST", path: "/items/posts", body: p }),
  update: (id, data) => ({ method: "PATCH", path: `/items/posts/${id}`, body: data }),
};
export const rows = (json) => (Array.isArray(json.data) ? json.data : [json.data]);
export const authorOf = (row) => row.author?.name;
export const tagsOf = (row) => row.tags.map((t) => t.tags_id.name);
