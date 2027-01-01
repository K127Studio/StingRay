import { database, exec, getAll, now, run } from "../lib/db/index.js";

/** Creates tables written here for SQLite: the types become those of the database in use. */
export const createTables = (statements: string) => exec(database.sql.ddl(statements));

/** Stingray's own tables. Everything prefixed `_sr_` is hidden from introspection and the data API. */
export async function bootstrapSystemTables() {
  await createTables(`
    CREATE TABLE IF NOT EXISTS _sr_models (
      name TEXT PRIMARY KEY,
      table_name TEXT NOT NULL UNIQUE,
      definition TEXT NOT NULL,
      introspected INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS _sr_components (
      name TEXT PRIMARY KEY,
      definition TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS _sr_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      env TEXT NOT NULL,
      sql TEXT NOT NULL,
      schema TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS _sr_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT,
      role TEXT NOT NULL,
      provider TEXT,
      provider_id TEXT,
      reset_token TEXT,
      reset_expires TEXT,
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS _sr_refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES _sr_users(id) ON DELETE CASCADE,
      family TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS _sr_refresh_family ON _sr_refresh_tokens(family);
    CREATE TABLE IF NOT EXISTS _sr_roles (
      name TEXT PRIMARY KEY,
      description TEXT,
      permissions TEXT NOT NULL DEFAULT '{}',
      rate_limit TEXT
    );
    CREATE TABLE IF NOT EXISTS _sr_api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      scopes TEXT NOT NULL DEFAULT '{}',
      ip_whitelist TEXT NOT NULL DEFAULT '[]',
      rate_limit TEXT,
      expires_at TEXT,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS _sr_webhooks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      model TEXT NOT NULL,
      events TEXT NOT NULL DEFAULT '["create","update","delete"]',
      secret TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS _sr_webhook_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      webhook_id INTEGER NOT NULL REFERENCES _sr_webhooks(id) ON DELETE CASCADE,
      event TEXT NOT NULL,
      model TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      response_status INTEGER,
      response_body TEXT,
      duration_ms INTEGER,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS _sr_deliveries_queue ON _sr_webhook_deliveries(status, next_attempt_at);
    CREATE TABLE IF NOT EXISTS _sr_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model TEXT NOT NULL,
      record_id TEXT NOT NULL,
      action TEXT NOT NULL,
      snapshot TEXT,
      user_id INTEGER,
      actor TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS _sr_revisions_record ON _sr_revisions(model, record_id);
    CREATE TABLE IF NOT EXISTS _sr_translations (
      model TEXT NOT NULL,
      record_id TEXT NOT NULL,
      locale TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (model, record_id, locale)
    );
    CREATE TABLE IF NOT EXISTS _sr_ai_usage (
      month TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      source TEXT NOT NULL,
      requests INTEGER NOT NULL,
      input INTEGER NOT NULL,
      output INTEGER NOT NULL,
      PRIMARY KEY (month, provider, model, source)
    );
    CREATE TABLE IF NOT EXISTS _sr_media (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL,
      original_name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      width INTEGER,
      height INTEGER,
      driver TEXT NOT NULL,
      storage_key TEXT NOT NULL,
      alt TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS _sr_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Two-factor auth (two_factor.ts): added to existing databases column by column.
  for (const [col, type] of [["two_factor_method", "TEXT"], ["totp_secret", "TEXT"], ["recovery_codes", "TEXT"], ["two_factor_enabled_at", "TEXT"]])
    await database.addColumn("_sr_users", col, type);
  await createTables(`
    CREATE TABLE IF NOT EXISTS _sr_2fa_challenges (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES _sr_users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL,
      method TEXT,
      code_hash TEXT,
      pending_secret TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      sent_at TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  // Webhooks: conditions, and whether the record goes with the message.
  await database.addColumn("_sr_webhooks", "conditions", "TEXT");
  await database.addColumn("_sr_webhooks", "content", "TEXT NOT NULL DEFAULT 'record'");

  // Media library: folders, focal point and metadata.
  for (const [col, type] of [["folder_id", "INTEGER"], ["focal_x", "REAL"], ["focal_y", "REAL"], ["title", "TEXT"], ["caption", "TEXT"], ["updated_at", "TEXT"]])
    await database.addColumn("_sr_media", col, type);
  await createTables(`
    CREATE TABLE IF NOT EXISTS _sr_media_folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      parent_id INTEGER REFERENCES _sr_media_folders(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );
  `);
  // Invitations: a user created without a password, who sets one from the email link.
  await database.addColumn("_sr_users", "invited_at", "TEXT");

  // What each role may open in the panel. The two starter roles are added once, then they are yours.
  const seedRole = (name: string, description: string, panel: object) =>
    run(`INSERT INTO _sr_roles (name, description, permissions, panel) VALUES (?, ?, '{}', ?) ON CONFLICT DO NOTHING`, [name, description, panel]);
  if (await database.addColumn("_sr_roles", "panel", "TEXT NOT NULL DEFAULT '{}'")) {
    await seedRole("developer", "Builds the data model and its APIs. No settings, apps, users or backups.", { content: "write", media: "write", schema: "write", apiKeys: "write", webhooks: "write", automations: "write" });
    await seedRole("viewer", "Looks at models and content, changes nothing.", { content: "read", media: "read", schema: "read", apiKeys: "read", webhooks: "read", automations: "read" });
  }
  await seedRole("admin", "Full access to everything.", {});
  await seedRole("public", "API requests without a token or API key. Not for people.", {});
}

const DEFAULT_SETTINGS: Record<string, unknown> = {
  auth: { oauthProviders: {} },
  rateLimit: { enabled: true, default: { windowMs: 60_000, max: 300 }, endpoints: {} },
  storage: { driver: "local", s3: { endpoint: "", region: "auto", bucket: "", accessKeyId: "", secretAccessKey: "", publicUrl: "" } },
  cache: { driver: "memory" },
  i18n: { locales: ["en", "it"], defaultLocale: "en" },
};

/** All of them, in memory: they are few, and every request reads some. */
const settings = new Map<string, unknown>();

/** At the start and after a database restore. */
export async function loadSettings() {
  const rows = await getAll<{ key: string; value: string }>(`SELECT key, value FROM _sr_settings`);
  settings.clear();
  for (const row of rows) settings.set(row.key, JSON.parse(row.value));
}

export const getSetting = <T = any>(key: string): T => (settings.has(key) ? settings.get(key) : DEFAULT_SETTINGS[key]) as T;

export async function setSetting(key: string, value: unknown) {
  await run(`INSERT INTO _sr_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, value]);
  settings.set(key, value);
}

export { now };
