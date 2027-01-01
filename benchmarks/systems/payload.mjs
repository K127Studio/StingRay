// Payload 3 on Next.js (production build), SQLite adapter, REST API, an API key. No admin page: the API does not need it.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const KEY = "00000000-bench-only-key-000000000000";
const write = (file, text) => (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, text));
export const name = "Payload";
export const pkg = "payload";
export const manifest = {
  name: "bench-payload", private: true, type: "module",
  dependencies: { payload: "3.97.0", "@payloadcms/next": "3.97.0", "@payloadcms/db-sqlite": "3.97.0", "@payloadcms/db-postgres": "3.97.0", next: "16.5.3", react: "^19.2.0", "react-dom": "^19.2.0", graphql: "^16.8.1" },
  devDependencies: { typescript: "^5.9.0", "@types/node": "^22", "@types/react": "^19", "@types/react-dom": "^19" },
};
export const install = ["npm", "install", "--no-audit", "--no-fund"];
export const env = (port, postgres) => ({ ...(postgres && { DATABASE_URL: postgres }), PORT: port, HOSTNAME: "127.0.0.1", NEXT_TELEMETRY_DISABLED: "1", PAYLOAD_TELEMETRY_DISABLED: "true", PAYLOAD_SECRET: "bench-secret-0123456789abcdef0123456789" });
export const start = ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1"];
export const health = "/api/posts?limit=1";
export const dbFile = (dir) => join(dir, "data.db");
export const headers = () => ({ authorization: `users API-Key ${KEY}` });

export async function prepare(dir, { exec, postgres }) {
  for (const end of ["", "-wal", "-shm", "-journal"]) rmSync(dbFile(dir) + end, { force: true });
  write(join(dir, "payload.config.js"), `import { buildConfig } from "payload";
${postgres ? `import { postgresAdapter } from "@payloadcms/db-postgres"` : `import { sqliteAdapter } from "@payloadcms/db-sqlite"`};
const text = (name) => ({ name, type: "text" });
export default buildConfig({
  secret: process.env.PAYLOAD_SECRET,
  telemetry: false,
  db: ${postgres ? "postgresAdapter({ pool: { connectionString: process.env.DATABASE_URL } })" : `sqliteAdapter({ client: { url: "file:./data.db" } })`},
  admin: { user: "users" },
  collections: [
    { slug: "users", auth: { useAPIKey: true }, fields: [] },
    { slug: "authors", fields: [text("name"), { name: "posts", type: "join", collection: "posts", on: "author" }] },
    { slug: "tags", fields: [text("name")] },
    { slug: "posts", fields: [text("title"), text("slug"), text("category"), { name: "views", type: "number" }, { name: "body", type: "textarea" }, { name: "published", type: "date" },
      { name: "author", type: "relationship", relationTo: "authors" }, { name: "tags", type: "relationship", relationTo: "tags", hasMany: true }] },
  ],
});
`);
  // The tables are made outside production, as the adapter requires; then a user with an API key.
  write(join(dir, "setup.js"), `import { getPayload } from "payload";
const { default: config } = await import("./payload.config.js");
const payload = await getPayload({ config });
await payload.create({ collection: "users", data: { email: "admin@example.com", password: "bench-only-password", enableAPIKey: true, apiKey: "${KEY}" } });
process.exit(0);
`);
  write(join(dir, "next.config.js"), `import { withPayload } from "@payloadcms/next/withPayload";\nexport default withPayload({});\n`);
  write(join(dir, "jsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@payload-config": ["./payload.config.js"] } } }));
  write(join(dir, "app/api/[...slug]/route.js"), `import config from "@payload-config";
import { REST_DELETE, REST_GET, REST_PATCH, REST_POST } from "@payloadcms/next/routes";
export const GET = REST_GET(config);
export const POST = REST_POST(config);
export const PATCH = REST_PATCH(config);
export const DELETE = REST_DELETE(config);
`);
  await exec(["setup.js"], dir, { ...env(3000, postgres), NODE_ENV: "development" });
  await exec(["node_modules/next/dist/bin/next", "build"], dir, { ...env(3000, postgres), NODE_ENV: "production" });
}

export function seed(db, { authors, tags, posts, links }) {
  const at = "2026-01-01T00:00:00.000Z";
  const author = db.prepare("INSERT INTO authors (id, name, updated_at, created_at) VALUES (?, ?, ?, ?)");
  for (const a of authors) author.run(a.id, a.name, at, at);
  const tag = db.prepare("INSERT INTO tags (id, name, updated_at, created_at) VALUES (?, ?, ?, ?)");
  for (const t of tags) tag.run(t.id, t.name, at, at);
  const post = db.prepare("INSERT INTO posts (id, title, slug, category, views, body, published, author_id, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const p of posts) post.run(p.id, p.title, p.slug, p.category, p.views, p.body, p.published, p.author, at, at);
  const link = db.prepare(`INSERT INTO posts_rels ("order", parent_id, path, tags_id) VALUES (?, ?, 'tags', ?)`);
  for (const [p, t, order] of links) link.run(order, p, t);
}
export const columns = { posts: "posts", slug: "slug", category: "category", published: "published" };

const LIST = ["title", "slug", "category", "views", "published"].map((f) => `select[${f}]=true`).join("&");
const list = (rest) => ({ path: `/api/posts?${LIST}&limit=25&depth=0&pagination=false&sort=-published&${rest}` });
export const requests = {
  byId: (id) => ({ path: `/api/posts/${id}?depth=0` }),
  bySlug: (slug) => ({ path: `/api/posts?where[slug][equals]=${slug}&limit=1&depth=0&pagination=false` }),
  newest: () => list(""),
  category: (c) => list(`where[category][equals]=${c}`),
  // With "pagination=false" pages are not possible: this one counts too.
  withRelations: (page) => ({ path: `/api/posts?${LIST}&select[author]=true&select[tags]=true&populate[authors][name]=true&populate[tags][name]=true&limit=25&page=${page}&depth=1&sort=-published` }),
  byTag: (t) => list(`where[tags][equals]=${t}`),
  contains: (word) => list(`where[title][like]=${word}`),
  authorsWithPosts: (page) => ({ path: `/api/authors?limit=10&page=${page}&depth=1&sort=id&joins[posts][limit]=5&joins[posts][sort]=id&populate[posts][title]=true` }),
  create: (p) => ({ method: "POST", path: "/api/posts?depth=0", body: p }),
  update: (id, data) => ({ method: "PATCH", path: `/api/posts/${id}?depth=0`, body: data }),
};
export const rows = (json) => json.docs ?? [json.doc ?? json];
export const authorOf = (row) => row.author?.name;
export const tagsOf = (row) => row.tags.map((t) => t.name);
