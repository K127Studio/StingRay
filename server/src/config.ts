import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { checkEnv } from "./configcheck.js";

// An empty variable ("JWT_SECRET=", or an unset one passed through by Docker Compose) counts as unset.
const env: Record<string, string | undefined> = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ""));

/* Stops here, before the database is opened, rather than run with a secret anyone can guess. */
const { errors, warnings } = checkEnv(env);
for (const w of warnings) console.warn(`[stingray] ${w}`);
if (errors.length) {
  for (const e of errors) console.error(`[stingray] refusing to start: ${e}`);
  process.exit(1);
}

/** Where the admin panel lives. Everything else on the domain is free for the site. */
export const PANEL = "/stingray";
/** The whole API again under the panel path, so one proxy rule for /stingray/* is enough. */
export const PANEL_API = `${PANEL}/_`;

function cacheMb(value: string | undefined) {
  const mb = Math.floor(Number(value ?? 64));
  return mb >= 1 ? Math.min(mb, 65_536) : 64;
}

const database = env.STINGRAY_DB ?? "data/stingray.db";

export const config = {
  port: Number(env.STINGRAY_PORT ?? 4000),
  env: env.STINGRAY_ENV ?? "development",
  /** A SQLite file, or the address of a PostgreSQL (postgres://…) or of a Cloudflare D1 (d1+http://…). */
  dbPath: database,
  /** Backups and what else the server keeps beside its database. */
  dataDir: env.STINGRAY_DATA_DIR ?? (/^(postgres(ql)?|d1\+https?):\/\//.test(database) ? "data" : dirname(database)),
  /** Memory (MB) SQLite may keep the database in, taken only as it reads. Its own default is 2: a search over a few thousand records would read the disk again every time. */
  dbCacheMb: cacheMb(env.STINGRAY_DB_CACHE_MB),
  /** A slow query of SQLite is stopped after this long (ms); 0 = never. */
  dbTimeoutMs: Math.max(0, Number(env.STINGRAY_DB_TIMEOUT ?? 60) || 0) * 1000,
  mediaDir: env.STINGRAY_MEDIA_DIR ?? "data/media",
  migrationsDir: env.STINGRAY_MIGRATIONS_DIR ?? "migrations",
  /** Apps installed from the online catalog. */
  appsDir: env.STINGRAY_APPS_DIR ?? "data/apps",
  /** Catalogs of apps, the first one first; "none" turns the online catalog off. */
  appRegistries: (env.STINGRAY_APP_REGISTRIES ?? "https://raw.githubusercontent.com/K127Studio/StingRayApps/main/registry.json")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s !== "none"),
  extensionsDir: env.STINGRAY_EXTENSIONS_DIR ?? "extensions",
  jwtSecret: env.JWT_SECRET ?? randomBytes(32).toString("hex"),
  accessTokenTtl: Number(env.ACCESS_TOKEN_TTL ?? 15 * 60),
  refreshTokenTtl: Number(env.REFRESH_TOKEN_TTL ?? 30 * 24 * 3600),
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  publicUrl: env.PUBLIC_URL ?? `http://localhost:${env.STINGRAY_PORT ?? 4000}`,
  isProduction: env.NODE_ENV === "production" || env.STINGRAY_ENV === "production",
  /** Proxies in front of the server whose X-Forwarded-For entry is believed (0 = none, direct). */
  trustProxy: env.STINGRAY_TRUST_PROXY === "true" ? 1 : Number(env.STINGRAY_TRUST_PROXY) || 0,
  /** How long a stopping server waits for requests, webhooks, automations and backups (ms). */
  shutdownTimeoutMs: Number(env.STINGRAY_SHUTDOWN_TIMEOUT_MS) || 8_000,
  /** Sites allowed to call the API from a browser (comma-separated origins); empty = any site. */
  corsOrigins: (env.STINGRAY_CORS_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean),
  /** How often scheduled publishing and scheduled automations are checked (ms). Lower it in tests. */
  schedulerIntervalMs: Math.max(Number(env.STINGRAY_SCHEDULER_INTERVAL_MS) || 30_000, 200),
};

/** Absolute address of a path, on the public URL. */
export const publicLink = (path: string) => `${config.publicUrl.replace(/\/$/, "")}${path}`;
