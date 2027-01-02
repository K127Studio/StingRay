import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { bodyLimit } from "hono/body-limit";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getPath } from "hono/utils/url";
import { config, PANEL, PANEL_API } from "./config.js";
import { ADMIN_DIST } from "./paths.js";
import { seedAdmin } from "./core/auth.js";
import { cache } from "./core/cache.js";
import { flushAudit } from "./core/audit.js";
import { database, getOne } from "./lib/db/index.js";
import { bus, startWebhookWorker } from "./core/events.js";
import { beginWrite, isPaused, beginStop, drain, isStopping, pendingWork } from "./core/lifecycle.js";
import { loadHookFiles, provideServices } from "./core/hooks.js";
import { readMedia } from "./core/media.js";
import { loadRoles } from "./core/permissions.js";
import { loadRegistry, onSchemaChange } from "./core/registry.js";
import { sealStoredSecrets } from "./core/settingsecrets.js";
import { bootstrapSystemTables, loadSettings } from "./core/system.js";
import { bootstrapCollabTables } from "./core/collab.js";
import { runScheduledPublishing } from "./core/mutations.js";
import { previewRecord, verifyPreviewToken } from "./core/preview.js";
import { ensureIndexes, refreshStatistics } from "./core/schema.js";
import { syncAllSearch } from "./core/search.js";
import { services } from "./core/services.js";
import { bootstrapBackupTables, removeLeftovers, runScheduledBackup } from "./core/backup.js";
import { bootstrapAutomationTables, startAutomations } from "./core/automations.js";
import { appAsset } from "./core/apps/catalog.js";
import { finishConnect } from "./core/apps/connect.js";
import { startApps } from "./core/apps/runner.js";
import { bootstrapAppTables } from "./core/apps/store.js";
import { HttpError } from "./core/types.js";
import { buildOpenApi } from "./api/openapi.js";
import { authRoutes } from "./http/auth.js";
import { dataRoutes, graphqlRoutes, realtimeRoutes } from "./http/data.js";
import { mediaAccess } from "./http/access.js";
import { mediaRoutes } from "./http/media.js";
import { rateLimit, withContext, type AppEnv } from "./http/env.js";
import { systemRoutes } from "./http/system.js";

await bootstrapSystemTables();
await loadSettings();
await sealStoredSecrets(); // storage and OAuth keys saved in clear by earlier versions
await bootstrapCollabTables();
removeLeftovers();
await bootstrapBackupTables();
await bootstrapAutomationTables();
await bootstrapAppTables();
await loadRegistry();
await ensureIndexes();
await syncAllSearch();
await loadRoles();
await seedAdmin();
onSchemaChange(() => cache.clear());
provideServices(services);
await loadHookFiles(config.extensionsDir);
await startApps();

// /stingray/_/api/… is /api/…: a site on the same domain only has to pass /stingray/* on.
const app = new Hono<AppEnv>({
  getPath: (request) => {
    const path = getPath(request);
    return path.startsWith(`${PANEL_API}/`) ? path.slice(PANEL_API.length) : path;
  },
});

app.onError((error, c) => {
  if (error instanceof HttpError) return c.json({ error: error.message, details: error.details }, error.status as any);
  if ((error as { code?: string }).code === "QUERY_TIMEOUT") return c.json({ error: error.message }, 503);
  console.error("[stingray]", error);
  return c.json({ error: config.isProduction ? "Internal error" : (error as Error).message }, 500);
});
app.notFound((c) => c.json({ error: `Not found: ${c.req.method} ${c.req.path}` }, 404));

// Tokens travel in headers, never cookies: no credentials, so another site cannot ride a session.
// STINGRAY_CORS_ORIGINS narrows which sites may call the API from a browser.
app.use(
  "*",
  cors({
    origin: (o) => (!config.corsOrigins.length ? o || "*" : config.corsOrigins.includes(o) ? o : null),
    credentials: false,
    allowHeaders: ["authorization", "content-type", "x-api-key", "x-locale"],
    exposeHeaders: ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"],
  }),
);

/* Security headers on every answer; the panel also gets a strict CSP and cannot be framed. */
const PANEL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
app.use("*", async (c, next) => {
  await next();
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "strict-origin-when-cross-origin");
  if (config.publicUrl.startsWith("https://")) c.header("strict-transport-security", "max-age=31536000; includeSubDomains");
  if (c.req.path === PANEL || c.req.path.startsWith(`${PANEL}/`)) {
    c.header("content-security-policy", PANEL_CSP);
    c.header("x-frame-options", "DENY");
  }
});

/* Request size: uploads, imports and backups may be large, everything else stays small. */
const tooLarge = (max: string) => () => {
  throw new HttpError(413, `Request too large (max ${max})`);
};
for (const path of ["/system/*", "/media", "/media/*"]) app.use(path, bodyLimit({ maxSize: 64 * 1024 * 1024, onError: tooLarge("64 MB") }));
for (const prefix of ["/api", "/graphql", "/auth", "/custom"]) {
  app.use(prefix, bodyLimit({ maxSize: 5 * 1024 * 1024, onError: tooLarge("5 MB") }));
  app.use(`${prefix}/*`, bodyLimit({ maxSize: 5 * 1024 * 1024, onError: tooLarge("5 MB") }));
}

/* For load balancers and containers: 503 while stopping, or when the database does not answer. */
app.get("/health", async (c) => {
  if (isStopping()) return c.json({ ok: false, stopping: true }, 503);
  try {
    await getOne("SELECT 1");
  } catch {
    return c.json({ ok: false }, 503);
  }
  return c.json({ ok: true, env: config.env });
});
/* While the data moves to another database: reading goes on, writing waits. */
app.use("*", async (c, next) => {
  const { method, path } = c.req;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS" || path === "/system/database/switch" || (method === "POST" && /^\/api\/[^/]+\/query$/.test(path))) return next();
  if (path === "/graphql" && !/\bmutation\b/.test(await c.req.text())) return next();
  if (isPaused()) return c.json({ error: "The database is being changed: try again in a moment" }, 503, { "retry-after": "10" });
  const end = beginWrite();
  try {
    await next();
  } finally {
    end();
  }
});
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

/* The media library for API keys: list, upload, edit, delete. Reading a file (below) is public. */
const libraryOnly = (mw: MiddlewareHandler<AppEnv>): MiddlewareHandler<AppEnv> => (c, next) => {
  const delivery = (c.req.method === "GET" || c.req.method === "HEAD") && /^\/media\/(?!folders$)/.test(c.req.path);
  return delivery ? next() : mw(c, next);
};
for (const path of ["/media", "/media/*"]) app.use(path, libraryOnly(withContext), libraryOnly(rateLimit), libraryOnly(mediaAccess));
app.route("/media", mediaRoutes);

/* Media delivery with on-the-fly transforms: /media/12/photo.jpg?w=400&format=webp */
app.get("/media/:id/:name?", async (c) => {
  const num = (v?: string) => (v ? Number(v) : undefined);
  const pick = <T extends string>(v: string | undefined, allowed: readonly T[]) => (v && (allowed as readonly string[]).includes(v) ? (v as T) : undefined);
  const { body, mime } = await readMedia(Number(c.req.param("id")), {
    w: num(c.req.query("w")),
    h: num(c.req.query("h")),
    fit: pick(c.req.query("fit"), ["cover", "contain", "inside", "outside", "fill"] as const),
    format: pick(c.req.query("format"), ["webp", "avif", "jpeg", "png"] as const),
    q: num(c.req.query("q")),
  });
  // Uploaded files come from users: never let the browser run them as a page of this origin
  // (where the admin keeps its session). The type is not sniffed, the CSP sandbox blocks scripts
  // (SVG, PDF), and anything not shown inline safely is a download.
  const inline = /^(image\/(png|jpe?g|gif|webp|avif|svg\+xml)|video\/|audio\/|application\/pdf$)/.test(mime);
  c.header("content-type", inline ? mime : "application/octet-stream");
  c.header("x-content-type-options", "nosniff");
  c.header("content-security-policy", "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; media-src 'self'; sandbox");
  c.header("cross-origin-resource-policy", "cross-origin");
  if (!inline) c.header("content-disposition", "attachment");
  c.header("cache-control", "public, max-age=31536000, immutable");
  return c.body(new Uint8Array(body));
});

/* Site preview: one record as editors see it, pending draft included, with a signed token. */
app.get("/preview/:model/:id", async (c) => {
  const { model, id } = c.req.param();
  verifyPreviewToken(model, id, c.req.query("token") ?? "");
  c.header("cache-control", "no-store");
  c.header("x-robots-tag", "noindex");
  return c.json({ data: await previewRecord(model, id, { locale: c.req.query("locale"), richText: c.req.query("richText") }) });
});

/* Icons and screenshots of apps, for <img> in the panel. An SVG opened on its own cannot run scripts. */
app.get("/app-assets/:id/*", async (c) => {
  const id = c.req.param("id");
  const { body, mime } = await appAsset(id, decodeURIComponent(c.req.path.slice(`/app-assets/${id}/`.length)));
  return c.body(new Uint8Array(body), 200, { "content-type": mime, "cache-control": "public, max-age=300", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
});

/* Where a vendor's site sends the admin back after "Connect": see core/apps/connect.ts. */
app.get("/app-connect/callback", async (c) => {
  c.header("cache-control", "no-store");
  return c.redirect(await finishConnect(c.req.query() as Record<string, string>));
});

/* Custom endpoints: every file in extensions/endpoints default-exports (router, services) => void */
const custom = new Hono<AppEnv>();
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

/* The panel (built with `npm run build`). In development Vite serves it on :5173. */
const dist = ADMIN_DIST;
if (existsSync(dist)) {
  // Absolute root: the panel lives in the package, wherever the project (cwd) is.
  app.use(`${PANEL}/*`, serveStatic({ root: dist, rewriteRequestPath: (p) => p.slice(PANEL.length) }));
  // Read on each request: a rebuild changes the asset hashes while the server keeps running.
  const page = (c: Context<AppEnv>) => c.html(readFileSync(join(dist, "index.html"), "utf8"));
  app.get(`${PANEL}/*`, page);
  // No redirect to add the slash: Next.js in front removes it, and the two would loop.
  app.get(PANEL, page);
}
app.get("/", (c) => c.redirect(existsSync(dist) ? `${PANEL}/` : "/openapi.json"));

startWebhookWorker();
// Scheduled publishing: every 30 s, records whose _publish_at has passed go live.
setInterval(async () => {
  if (isStopping()) return;
  try {
    await runScheduledPublishing();
  } catch (error) {
    console.error("[stingray] scheduled publishing:", error);
  }
}, config.schedulerIntervalMs).unref();
// Automatic backups: checked every 5 minutes against the configured interval.
setInterval(() => runScheduledBackup().catch((error) => console.error("[stingray] scheduled backup:", error)), 5 * 60_000).unref();
// Tables grow: SQLite looks again at the ones that changed a lot.
setInterval(() => void (!isStopping() && refreshStatistics()), 60 * 60_000).unref();
startAutomations();

const server = serve({ fetch: app.fetch, port: config.port }, async (info) => {
  console.log(`[stingray] API on http://localhost:${info.port} (${config.env}) · ${database.kind === "sqlite" ? config.dbPath : await database.version()}`);
});

/**
 * Clean stop: no new connections, realtime streams closed, open requests and background work
 * finished (up to STINGRAY_SHUTDOWN_TIMEOUT_MS), then the database is closed.
 */
async function shutdown(why: string) {
  if (isStopping()) return;
  beginStop();
  console.log(`[stingray] ${why}: stopping`);
  const http = server as import("node:http").Server;
  const closed = new Promise<void>((done) => http.close(() => done()));
  // Kept-alive connections count as open: close each one as soon as it has nothing in flight.
  const idle = setInterval(() => http.closeIdleConnections(), 100);
  bus.emit("shutdown");
  const finished = await Promise.race([closed.then(drain).then(() => true), new Promise<false>((r) => setTimeout(() => r(false), config.shutdownTimeoutMs))]);
  clearInterval(idle);
  if (!finished) {
    console.warn(`[stingray] still busy after ${config.shutdownTimeoutMs} ms (${pendingWork()} background task(s)): stopping anyway`);
    http.closeAllConnections();
  }
  await Promise.race([flushAudit(), new Promise((r) => setTimeout(r, 1000))]);
  try {
    await database.close();
  } catch (error) {
    console.error("[stingray] closing the database:", (error as Error).message);
  }
  console.log("[stingray] stopped");
  process.exit(0);
}
// An extension that forgets an `await` (db.run, email.send…) must not stop the server for everybody.
process.on("unhandledRejection", (error) => console.error("[stingray] a call that nobody awaited failed:", error));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
// Windows has no signals to catch: `stingray dev` and PM2 send this message instead.
if (process.send) process.on("message", (m) => void (m === "shutdown" && shutdown("shutdown requested")));
