import { randomBytes } from "node:crypto";

const env = process.env;

export const config = {
  port: Number(env.STINGRAY_PORT ?? 4000),
  env: env.STINGRAY_ENV ?? "development",
  dbPath: env.STINGRAY_DB ?? "data/stingray.db",
  mediaDir: env.STINGRAY_MEDIA_DIR ?? "data/media",
  migrationsDir: env.STINGRAY_MIGRATIONS_DIR ?? "migrations",
  extensionsDir: env.STINGRAY_EXTENSIONS_DIR ?? "extensions",
  jwtSecret: env.JWT_SECRET ?? randomBytes(32).toString("hex"),
  accessTokenTtl: Number(env.ACCESS_TOKEN_TTL ?? 15 * 60),
  refreshTokenTtl: Number(env.REFRESH_TOKEN_TTL ?? 30 * 24 * 3600),
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  publicUrl: env.PUBLIC_URL ?? `http://localhost:${env.STINGRAY_PORT ?? 4000}`,
  isProduction: env.NODE_ENV === "production",
  /** Sites allowed to call the API from a browser (comma-separated origins); empty = any site. */
  corsOrigins: (env.STINGRAY_CORS_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean),
  /** How often scheduled publishing and scheduled automations are checked (ms). Lower it in tests. */
  schedulerIntervalMs: Math.max(Number(env.STINGRAY_SCHEDULER_INTERVAL_MS) || 30_000, 200),
};

if (!env.JWT_SECRET) console.warn("[stingray] JWT_SECRET not set: tokens will not survive a restart.");
