// Strapi 5: content types as files, an API token made at the first start, no draft & publish.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const write = (file, value) => (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2)));
const relation = (relation, target, side) => ({ type: "relation", relation, target: `api::${target}.${target}`, ...side });

export const name = "Strapi";
export const pkg = "@strapi/strapi";
export const install = ["npx", "--yes", "create-strapi-app@5.68.0", "strapi", "--js", "--use-npm", "--dbclient", "sqlite", "--dbfile", ".tmp/data.db", "--non-interactive", "--no-run", "--no-git-init", "--no-example", "--install", "--skip-cloud", "&&", "npm", "install", "pg@8", "--prefix", "strapi", "--no-audit", "--no-fund"];
export const env = (port, postgres) => ({ HOST: "127.0.0.1", PORT: port, STRAPI_TELEMETRY_DISABLED: "true", ...(postgres ? { DATABASE_CLIENT: "postgres", DATABASE_URL: postgres } : { DATABASE_CLIENT: "sqlite", DATABASE_FILENAME: ".tmp/data.db" }) });
export const start = ["node_modules/@strapi/strapi/bin/strapi.js", "start"];
export const health = "/_health";
export const dbFile = (dir) => join(dir, ".tmp/data.db");

export async function prepare(dir, { exec }) {
  for (const end of ["", "-wal", "-shm", "-journal"]) rmSync(dbFile(dir) + end, { force: true });
  rmSync(join(dir, "token.txt"), { force: true });
  mkdirSync(join(dir, ".tmp"), { recursive: true });
  const types = {
    author: { name: { type: "string" }, posts: relation("oneToMany", "post", { mappedBy: "author" }) },
    tag: { name: { type: "string" }, posts: relation("manyToMany", "post", { mappedBy: "tags" }) },
    post: {
      title: { type: "string" }, slug: { type: "string" }, category: { type: "string" }, views: { type: "integer" }, body: { type: "text" }, published: { type: "datetime" },
      author: relation("manyToOne", "author", { inversedBy: "posts" }), tags: relation("manyToMany", "tag", { inversedBy: "posts" }),
    },
  };
  for (const [type, attributes] of Object.entries(types)) {
    const at = join(dir, "src/api", type);
    write(join(at, "content-types", type, "schema.json"), { kind: "collectionType", collectionName: `${type}s`, info: { singularName: type, pluralName: `${type}s`, displayName: type }, options: { draftAndPublish: false }, attributes });
    for (const part of ["controller", "service", "router"])
      write(join(at, part === "router" ? "routes" : `${part}s`, `${type}.js`), `module.exports = require("@strapi/strapi").factories.createCore${part[0].toUpperCase()}${part.slice(1)}("api::${type}.${type}");\n`);
  }
  // No line in the log for every request: none of the others writes one with these settings.
  write(join(dir, "config/logger.js"), `module.exports = { level: "warn" };\n`);
  // The token is written where the benchmark reads it.
  write(join(dir, "src/index.js"), `const fs = require("node:fs");
module.exports = {
  register() {},
  async bootstrap({ strapi }) {
    if (await strapi.db.query("admin::api-token").findOne({ where: { name: "bench" } })) return;
    const { accessKey } = await strapi.service("admin::api-token").create({ name: "bench", description: "", type: "full-access", lifespan: null });
    fs.writeFileSync("token.txt", accessKey);
  },
};
`);
  if (!["build", "dist/build"].some((at) => existsSync(join(dir, at, "index.html")))) await exec(["node_modules/@strapi/strapi/bin/strapi.js", "build"], dir, { NODE_ENV: "production", ...env(1337) });
}

export const headers = (dir) => ({ authorization: `Bearer ${readFileSync(join(dir, "token.txt"), "utf8").trim()}` });

/** Strapi keeps relations in tables of their own, with the order of each side. */
export function seed(db, { authors, tags, posts, links }) {
  const doc = (kind, id) => (kind + String(id)).padEnd(24, "x");
  const at = Date.parse("2026-01-01");
  const base = "document_id, created_at, updated_at, published_at";
  const author = db.prepare(`INSERT INTO authors (id, name, ${base}) VALUES (?, ?, ?, ?, ?, ?)`);
  for (const a of authors) author.run(a.id, a.name, doc("a", a.id), at, at, at);
  const tag = db.prepare(`INSERT INTO tags (id, name, ${base}) VALUES (?, ?, ?, ?, ?, ?)`);
  for (const t of tags) tag.run(t.id, t.name, doc("t", t.id), at, at, at);
  const post = db.prepare(`INSERT INTO posts (id, title, slug, category, views, body, published, ${base}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const owner = db.prepare(`INSERT INTO posts_author_lnk (post_id, author_id, post_ord) VALUES (?, ?, ?)`);
  for (const p of posts) {
    post.run(p.id, p.title, p.slug, p.category, p.views, p.body, Date.parse(p.published), doc("p", p.id), at, at, at);
    owner.run(p.id, p.author, p.id);
  }
  const link = db.prepare(`INSERT INTO posts_tags_lnk (post_id, tag_id, tag_ord, post_ord) VALUES (?, ?, ?, ?)`);
  let i = 0;
  for (const [p, t] of links) link.run(p, t, i, i++);
}
export const columns = { posts: "posts", slug: "slug", category: "category", published: "published" };

const LIST = "fields[0]=title&fields[1]=slug&fields[2]=category&fields[3]=views&fields[4]=published";
const list = (rest, size = 25) => ({ path: `/api/posts?${LIST}&pagination[pageSize]=${size}&pagination[withCount]=false&${rest}` });
export const requests = {
  byId: (id) => ({ path: `/api/posts/${`p${id}`.padEnd(24, "x")}` }),
  bySlug: (slug) => ({ path: `/api/posts?filters[slug][$eq]=${slug}&pagination[pageSize]=1&pagination[withCount]=false` }),
  newest: () => list("sort=published:desc"),
  category: (c) => list(`filters[category][$eq]=${c}&sort=published:desc`),
  withRelations: (page) => list(`sort=published:desc&pagination[page]=${page}&populate[author][fields][0]=name&populate[tags][fields][0]=name`),
  byTag: (t) => list(`filters[tags][id][$eq]=${t}&sort=published:desc`),
  contains: (word) => list(`filters[title][$contains]=${word}&sort=published:desc`),
  // No limit per parent: Strapi can only load every post of each author.
  authorsWithPosts: null,
  create: (p) => ({ method: "POST", path: "/api/posts", body: { data: p } }),
  update: (id, data) => ({ method: "PUT", path: `/api/posts/${`p${id}`.padEnd(24, "x")}`, body: { data } }),
};
export const rows = (json) => (Array.isArray(json.data) ? json.data : [json.data]);
export const authorOf = (row) => row.author?.name;
export const tagsOf = (row) => row.tags.map((t) => t.name);
