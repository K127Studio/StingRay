import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "./config.js";
import { ADMIN_DIST } from "./paths.js";
import { seedAdmin } from "./core/auth.js";
import { cache } from "./core/cache.js";
import { all, get, run } from "./core/db.js";
import { publish, startWebhookWorker } from "./core/events.js";
import { loadHookFiles } from "./core/hooks.js";
import { readMedia } from "./core/media.js";
import { bulkCreate, bulkDelete, bulkUpdate, createRecord, deleteRecord, updateRecord } from "./core/mutations.js";
import { loadRoles } from "./core/permissions.js";
import { findOne, query } from "./core/query.js";
import { loadRegistry, onSchemaChange } from "./core/registry.js";
import { bootstrapSystemTables } from "./core/system.js";
import { bootstrapCollabTables } from "./core/collab.js";
import { runScheduledPublishing } from "./core/mutations.js";
import { previewRecord, verifyPreviewToken } from "./core/preview.js";
import { syncAllSearch } from "./core/search.js";
import { bootstrapBackupTables, runScheduledBackup } from "./core/backup.js";
import { bootstrapAutomationTables, startAutomations } from "./core/automations.js";
import { HttpError, SYSTEM_CTX } from "./core/types.js";
import { buildOpenApi } from "./api/openapi.js";
import { authRoutes } from "./http/auth.js";
import { dataRoutes, graphqlRoutes, realtimeRoutes } from "./http/data.js";
import { rateLimit, withContext, type AppEnv } from "./http/env.js";
import { systemRoutes } from "./http/system.js";

bootstrapSystemTables();
bootstrapCollabTables();
bootstrapBackupTables();
bootstrapAutomationTables();
loadRegistry();
syncAllSearch();
loadRoles();
seedAdmin();
onSchemaChange(() => cache.clear());
await loadHookFiles(config.extensionsDir);

const app = new Hono<AppEnv>();

app.onError((error, c) => {
  if (error instanceof HttpError) return c.json({ error: error.message, details: error.details }, error.status as any);
  console.error("[stingray]", error);
  return c.json({ error: config.isProduction ? "Internal error" : (error as Error).message }, 500);
});
app.notFound((c) => c.json({ error: `Not found: ${c.req.method} ${c.req.path}` }, 404));

app.use("*", cors({ origin: (o) => o, credentials: true, allowHeaders: ["authorization", "content-type", "x-api-key", "x-locale"], exposeHeaders: ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"] }));

app.get("/health", (c) => c.json({ ok: true, env: config.env }));
app.get("/openapi.json", (c) => c.json(buildOpenApi()));

for (const prefix of ["/api", "/graphql", "/realtime", "/auth", "/system", "/custom"]) {
  app.use(prefix, withContext);
  app.use(`${prefix}/*`, withContext);
}
for (const prefix of ["/api", "/graphql", "/custom"]) {
  app.use(prefix, rateLimit);
  app.use(`${prefix}/*`, rateLimit);
}
app.use("/auth/login", rateLimit);
app.use("/auth/invite", rateLimit);
app.use("/auth/accept-invite", rateLimit);

app.route("/api", dataRoutes);
app.route("/graphql", graphqlRoutes);
app.route("/realtime", realtimeRoutes);
app.route("/auth", authRoutes);
app.route("/system", systemRoutes);

/* Media delivery with on-the-fly transforms: /media/12/photo.jpg?w=400&format=webp */
app.get("/media/:id/:name?", async (c) => {
  const num = (v?: string) => (v ? Number(v) : undefined);
  const { body, mime } = await readMedia(Number(c.req.param("id")), {
    w: num(c.req.query("w")),
    h: num(c.req.query("h")),
    fit: c.req.query("fit") as any,
    format: c.req.query("format") as any,
    q: num(c.req.query("q")),
  });
  c.header("content-type", mime);
  c.header("cache-control", "public, max-age=31536000, immutable");
  return c.body(new Uint8Array(body));
});

/* Site preview: one record as editors see it, pending draft included, with a signed token. */
app.get("/preview/:model/:id", (c) => {
  const { model, id } = c.req.param();
  verifyPreviewToken(model, id, c.req.query("token") ?? "");
  c.header("cache-control", "no-store");
  c.header("x-robots-tag", "noindex");
  return c.json({ data: previewRecord(model, id, { locale: c.req.query("locale"), richText: c.req.query("richText") }) });
});

/* Custom endpoints: every file in extensions/endpoints default-exports (router, services) => void */
const custom = new Hono<AppEnv>();
const services = { query, findOne, createRecord, updateRecord, deleteRecord, bulkCreate, bulkUpdate, bulkDelete, db: { all, get, run }, cache, publish, HttpError, SYSTEM_CTX };
export type StingrayServices = typeof services;
const endpointsDir = resolve(config.extensionsDir, "endpoints");
if (existsSync(endpointsDir)) {
  for (const file of readdirSync(endpointsDir).filter((f) => /\.(ts|js|mjs)$/.test(f) && !f.endsWith(".d.ts"))) {
    try {
      const mod = await import(pathToFileURL(join(endpointsDir, file)).href);
      await mod.default?.(custom, services);
      console.log(`[stingray] custom endpoints loaded: ${file}`);
    } catch (error) {
      console.error(`[stingray] could not load endpoints/${file}:`, error);
    }
  }
}
app.route("/custom", custom);

/* Admin panel (built with `npm run build`). In development Vite serves it on :5173. */
const dist = ADMIN_DIST;
if (existsSync(dist)) {
  // Absolute root: the admin lives in the package, wherever the project (cwd) is.
  app.use("/admin/*", serveStatic({ root: dist, rewriteRequestPath: (p) => p.replace(/^\/admin/, "") }));
  // Read on each request: a rebuild changes the asset hashes while the server keeps running.
  app.get("/admin/*", (c) => c.html(readFileSync(join(dist, "index.html"), "utf8")));
  app.get("/admin", (c) => c.redirect("/admin/"));
}
app.get("/", (c) => c.redirect(existsSync(dist) ? "/admin/" : "/openapi.json"));

startWebhookWorker();
// Scheduled publishing: every 30 s, records whose _publish_at has passed go live.
setInterval(() => {
  try {
    runScheduledPublishing();
  } catch (error) {
    console.error("[stingray] scheduled publishing:", error);
  }
}, config.schedulerIntervalMs).unref();
// Automatic backups: checked every 5 minutes against the configured interval.
setInterval(() => runScheduledBackup().catch((error) => console.error("[stingray] scheduled backup:", error)), 5 * 60_000).unref();
startAutomations();

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`[stingray] API on http://localhost:${info.port} (${config.env}) · db ${config.dbPath}`);
});
