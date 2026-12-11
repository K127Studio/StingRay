import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { config } from "../config.js";
import { cache } from "./cache.js";
import { all, db, get, q, run, now } from "./db.js";
import { adapterFor } from "./media.js";
import { loadRoles } from "./permissions.js";
import { emitSchemaChange, listModels, loadRegistry } from "./registry.js";
import { reindex } from "./search.js";
import { clearSettingsCache, getSetting, setSetting } from "./system.js";
import { HttpError } from "./types.js";

/**
 * Database backups. A backup is a consistent copy of the whole SQLite file made with VACUUM INTO
 * (safe while the API keeps writing), kept in data/backups or in the media storage (S3/R2) under
 * backups/. Restoring copies every table from the backup into the live database in one transaction,
 * after taking a safety backup, so the API never stops.
 */

export interface BackupSettings {
  enabled: boolean;
  /** Hours between automatic backups. */
  intervalHours: number;
  /** Automatic backups kept; older ones are deleted. Manual and safety backups are kept until deleted. */
  keep: number;
  /** local: data/backups. storage: the media storage driver (local folder, S3 or R2). */
  destination: "local" | "storage";
}

const DEFAULTS: BackupSettings = { enabled: false, intervalHours: 24, keep: 7, destination: "local" };
const localDir = () => resolve(dirname(resolve(config.dbPath)), "backups");
const NAME = /^stingray-\d{8}-\d{6}-(auto|manual|safety)\.db$/;
// Never restored: the list of backups itself must survive a restore.
const KEEP_LIVE = new Set(["_sr_backups"]);

export function bootstrapBackupTables() {
  db.exec(`CREATE TABLE IF NOT EXISTS _sr_backups (
    name TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    destination TEXT NOT NULL,
    driver TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`);
}

export function loadBackupSettings(): BackupSettings {
  return { ...DEFAULTS, ...(getSetting<Partial<BackupSettings>>("backups") ?? {}) };
}

export function saveBackupSettings(input: Partial<BackupSettings>) {
  const next: BackupSettings = {
    enabled: !!input.enabled,
    intervalHours: Math.min(Math.max(Number(input.intervalHours) || 24, 1), 24 * 30),
    keep: Math.min(Math.max(Math.round(Number(input.keep) || 7), 1), 365),
    destination: input.destination === "storage" ? "storage" : "local",
  };
  setSetting("backups", next);
  return next;
}

export function listBackups() {
  return all(`SELECT * FROM _sr_backups ORDER BY created_at DESC`);
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

/** Makes a backup now. kind: manual (from the admin), auto (timer), safety (before a restore). */
export async function createBackup(kind: "manual" | "auto" | "safety" = "manual") {
  const settings = loadBackupSettings();
  const name = `stingray-${stamp()}-${kind}.db`;
  mkdirSync(localDir(), { recursive: true });
  const file = join(localDir(), name);
  rmSync(file, { force: true });
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const size = statSync(file).size;
  let driver = "local";
  let key = name;
  if (settings.destination === "storage") {
    const adapter = adapterFor();
    driver = adapter.name;
    key = `backups/${name}`;
    await adapter.put(key, readFileSync(file), "application/vnd.sqlite3");
    // A local media driver already wrote a copy in the media folder: drop the temporary file.
    rmSync(file, { force: true });
  }
  run(`INSERT INTO _sr_backups (name, kind, destination, driver, storage_key, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [name, kind, settings.destination, driver, key, size, now()]);
  if (kind === "auto") await prune(settings.keep);
  return get(`SELECT * FROM _sr_backups WHERE name = ?`, [name]);
}

async function prune(keep: number) {
  const autos = all<{ name: string }>(`SELECT name FROM _sr_backups WHERE kind = 'auto' ORDER BY created_at DESC`);
  for (const b of autos.slice(keep)) await deleteBackup(b.name).catch((e) => console.warn("[stingray] backup prune:", e.message));
}

function rowOf(name: string) {
  if (!NAME.test(name)) throw new HttpError(400, "Invalid backup name");
  const row = get<{ name: string; destination: string; driver: string; storage_key: string }>(`SELECT * FROM _sr_backups WHERE name = ?`, [name]);
  if (!row) throw new HttpError(404, "Backup not found");
  return row;
}

/** The backup file's bytes (download, restore). */
export async function readBackup(name: string): Promise<Buffer> {
  const row = rowOf(name);
  if (row.destination === "local") {
    const file = join(localDir(), row.name);
    if (!existsSync(file)) throw new HttpError(404, "Backup file is missing");
    return readFileSync(file);
  }
  return adapterFor(row.driver).get(row.storage_key);
}

export async function deleteBackup(name: string) {
  const row = rowOf(name);
  if (row.destination === "local") rmSync(join(localDir(), row.name), { force: true });
  else await adapterFor(row.driver).delete(row.storage_key);
  run(`DELETE FROM _sr_backups WHERE name = ?`, [name]);
}

/** Replaces the live data with a backup's. A safety backup of the current state is taken first. */
export async function restoreBackup(name: string) {
  const bytes = await readBackup(name);
  if (bytes.subarray(0, 16).toString("latin1") !== "SQLite format 3\u0000") throw new HttpError(400, "Not a SQLite database");
  const safety = await createBackup("safety");
  const tmp = join(localDir(), `.restore-${Date.now()}.db`);
  writeFileSync(tmp, bytes);
  const ftsShadow = /_(data|idx|content|docsize|config)$/;
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec(`ATTACH DATABASE '${tmp.replace(/'/g, "''")}' AS b`);
    try {
      const check = get<{ integrity_check: string }>(`PRAGMA b.integrity_check`);
      if (check?.integrity_check !== "ok") throw new HttpError(400, "The backup is damaged");
      db.exec("BEGIN IMMEDIATE");
      try {
        const live = all<{ name: string; type: string }>(`SELECT name, type FROM main.sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'`);
        // Search indexes are dropped and rebuilt from the data afterwards.
        for (const t of live) if (t.type === "view") db.exec(`DROP VIEW IF EXISTS main.${q(t.name)}`);
        for (const t of live) if (t.type === "table" && t.name.startsWith("_sr_fts_") && t.name !== "_sr_fts_meta" && !ftsShadow.test(t.name)) db.exec(`DROP TABLE IF EXISTS main.${q(t.name)}`);
        for (const t of all<{ name: string }>(`SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`))
          if (!KEEP_LIVE.has(t.name)) db.exec(`DROP TABLE IF EXISTS main.${q(t.name)}`);
        const tables = all<{ name: string; sql: string }>(`SELECT name, sql FROM b.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL`).filter(
          (t) => (!KEEP_LIVE.has(t.name) && !t.name.startsWith("_sr_fts_")) || t.name === "_sr_fts_meta",
        );
        for (const t of tables) {
          db.exec(t.sql);
          db.exec(`INSERT INTO main.${q(t.name)} SELECT * FROM b.${q(t.name)}`);
        }
        for (const o of all<{ sql: string }>(`SELECT sql FROM b.sqlite_master WHERE type IN ('index', 'trigger', 'view') AND sql IS NOT NULL AND tbl_name NOT LIKE '_sr_fts_%'`)) db.exec(o.sql);
        if (get(`SELECT 1 FROM b.sqlite_master WHERE name = 'sqlite_sequence'`)) {
          db.exec(`DELETE FROM main.sqlite_sequence`);
          db.exec(`INSERT INTO main.sqlite_sequence SELECT * FROM b.sqlite_sequence`);
        }
        const violations = all(`PRAGMA main.foreign_key_check`);
        if (violations.length) throw new HttpError(409, "The backup has broken foreign keys", violations.slice(0, 10));
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.exec("DETACH DATABASE b");
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
    rmSync(tmp, { force: true });
  }
  // Everything in memory came from the old data: reload it.
  clearSettingsCache();
  loadRegistry();
  loadRoles();
  cache.clear();
  db.exec(`DELETE FROM _sr_fts_meta`);
  for (const m of listModels()) if (m.search.enabled) reindex(m);
  emitSchemaChange();
  return { restored: name, safetyBackup: (safety as any)?.name };
}

/** Timer: an automatic backup when the interval has passed since the last one. */
export async function runScheduledBackup() {
  const s = loadBackupSettings();
  if (!s.enabled) return null;
  const last = get<{ created_at: string }>(`SELECT created_at FROM _sr_backups WHERE kind = 'auto' ORDER BY created_at DESC LIMIT 1`);
  if (last && Date.now() - new Date(last.created_at).getTime() < s.intervalHours * 3600_000) return null;
  return createBackup("auto");
}
