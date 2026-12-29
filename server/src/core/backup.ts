import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { config } from "../config.js";
import { bootstrapAutomationTables } from "./automations.js";
import { cache } from "./cache.js";
import { bootstrapCollabTables } from "./collab.js";
import { all, db, get, q, run, now } from "./db.js";
import { isStopping, track } from "./lifecycle.js";
import { adapterFor } from "./media.js";
import { loadRoles } from "./permissions.js";
import { emitSchemaChange, listModels, loadRegistry } from "./registry.js";
import { ensureIndexes } from "./schema.js";
import { reindex } from "./search.js";
import { sealStoredSecrets } from "./settingsecrets.js";
import { bootstrapSystemTables, clearSettingsCache, getSetting, setSetting } from "./system.js";
import { readTarGz, TarGzWriter } from "./tar.js";
import { HttpError } from "./types.js";

/**
 * Backups of the database, the media files, or both. The database part is a consistent copy of the
 * SQLite file made with VACUUM INTO (safe while the API keeps writing). A database-only backup is that
 * .db file; one with media is a .tar.gz holding manifest.json, stingray.db (when included) and
 * media/<storage key> for every file, read from whatever storage driver holds it. Backups are kept in
 * data/backups or in the media storage (S3/R2) under backups/. Restoring takes a safety backup of the
 * same content first, copies every table back in one transaction and/or writes the files back, so the
 * API never stops.
 */

export type BackupContent = "db" | "media" | "both";

export interface BackupSettings {
  enabled: boolean;
  /** Hours between automatic backups. */
  intervalHours: number;
  /** Automatic backups kept; older ones are deleted. Manual and safety backups are kept until deleted. */
  keep: number;
  /** local: data/backups. storage: the media storage driver (local folder, S3 or R2). */
  destination: "local" | "storage";
  /** What automatic backups contain. */
  content: BackupContent;
}

const DEFAULTS: BackupSettings = { enabled: false, intervalHours: 24, keep: 7, destination: "local", content: "db" };
const CONTENTS: BackupContent[] = ["db", "media", "both"];
const contentOf = (v: unknown): BackupContent => (CONTENTS.includes(v as BackupContent) ? (v as BackupContent) : "db");
const localDir = () => resolve(dirname(resolve(config.dbPath)), "backups");
const NAME = /^stingray-\d{8}-\d{6}-(auto|manual|safety)(\.db|-media\.tar\.gz|-full\.tar\.gz)$/;
// Never restored: the list of backups itself must survive a restore.
const KEEP_LIVE = new Set(["_sr_backups"]);

/** Temporary files of a backup, download or restore that a crash or forced stop cut short. */
function removeLeftovers() {
  if (!existsSync(localDir())) return;
  for (const f of readdirSync(localDir())) if (/^\.(partial|download|restore)-/.test(f)) rmSync(join(localDir(), f), { force: true });
}

export function bootstrapBackupTables() {
  removeLeftovers();
  db.exec(`CREATE TABLE IF NOT EXISTS _sr_backups (
    name TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    destination TEXT NOT NULL,
    driver TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`);
  if (!all<{ name: string }>(`PRAGMA table_info(_sr_backups)`).some((c) => c.name === "content")) db.exec(`ALTER TABLE _sr_backups ADD COLUMN content TEXT NOT NULL DEFAULT 'db'`);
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
    content: contentOf(input.content),
  };
  setSetting("backups", next);
  return next;
}

export function listBackups() {
  return all(`SELECT * FROM _sr_backups ORDER BY created_at DESC`);
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

const vacuumInto = (file: string) => db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);

interface MediaEntry {
  id: number;
  key: string;
  driver: string;
}

/** Writes the .tar.gz: manifest, database copy (optional), then every media file. */
async function writeArchive(file: string, content: BackupContent) {
  const media = all<{ id: number; storage_key: string; driver: string }>(`SELECT id, storage_key, driver FROM _sr_media ORDER BY id`);
  const entries: MediaEntry[] = [];
  const missing: number[] = [];
  const tar = new TarGzWriter(file);
  try {
    if (content === "both") {
      const tmp = `${file}.db`;
      rmSync(tmp, { force: true });
      vacuumInto(tmp);
      try {
        await tar.add("stingray.db", readFileSync(tmp));
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    for (const m of media) {
      try {
        const bytes = await adapterFor(m.driver).get(m.storage_key);
        await tar.add(`media/${m.storage_key}`, bytes);
        entries.push({ id: m.id, key: m.storage_key, driver: m.driver });
      } catch {
        // A file already missing from storage: noted in the manifest, the backup goes on.
        missing.push(m.id);
      }
    }
    await tar.add("manifest.json", Buffer.from(JSON.stringify({ format: 1, content, createdAt: now(), media: entries, missing }, null, 2)));
  } finally {
    await tar.close();
  }
}

/**
 * Makes a backup now. kind: manual (from the admin), auto (timer), safety (before a restore).
 * content: database, media files or both (default: the automatic backup setting).
 */
export const createBackup = (kind: "manual" | "auto" | "safety" = "manual", contentInput?: BackupContent) => track(makeBackup(kind, contentInput));

async function makeBackup(kind: "manual" | "auto" | "safety", contentInput?: BackupContent) {
  const settings = loadBackupSettings();
  const content = contentInput ? contentOf(contentInput) : settings.content;
  const name = `stingray-${stamp()}-${kind}${content === "db" ? ".db" : content === "media" ? "-media.tar.gz" : "-full.tar.gz"}`;
  mkdirSync(localDir(), { recursive: true });
  const file = join(localDir(), name);
  // Written under a temporary name: a file with a backup's name is always a complete one.
  const partial = join(localDir(), `.partial-${name}`);
  rmSync(partial, { force: true });
  try {
    if (content === "db") vacuumInto(partial);
    else await writeArchive(partial, content);
    renameSync(partial, file);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  const size = statSync(file).size;
  let driver = "local";
  let key = name;
  if (settings.destination === "storage") {
    const adapter = adapterFor();
    driver = adapter.name;
    key = `backups/${name}`;
    // Streamed from disk: S3/R2 get it in parts, so big media archives never sit in memory.
    await adapter.putFile(key, file, content === "db" ? "application/vnd.sqlite3" : "application/gzip");
    // A local media driver already wrote a copy in the media folder: drop the temporary file.
    rmSync(file, { force: true });
  }
  run(`INSERT INTO _sr_backups (name, kind, destination, driver, storage_key, size, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [name, kind, settings.destination, driver, key, size, content, now()]);
  if (kind === "auto") await prune(settings.keep);
  return get(`SELECT * FROM _sr_backups WHERE name = ?`, [name]);
}

async function prune(keep: number) {
  const autos = all<{ name: string }>(`SELECT name FROM _sr_backups WHERE kind = 'auto' ORDER BY created_at DESC`);
  for (const b of autos.slice(keep)) await deleteBackup(b.name).catch((e) => console.warn("[stingray] backup prune:", e.message));
}

function rowOf(name: string) {
  if (!NAME.test(name)) throw new HttpError(400, "Invalid backup name");
  const row = get<{ name: string; destination: string; driver: string; storage_key: string; content: BackupContent }>(`SELECT * FROM _sr_backups WHERE name = ?`, [name]);
  if (!row) throw new HttpError(404, "Backup not found");
  return row;
}

/**
 * The backup as a file on this server, for download and restore. Backups in S3/R2 are streamed to a
 * temporary file; call cleanup() when done with it.
 */
export async function backupFile(name: string): Promise<{ path: string; cleanup: () => void }> {
  const row = rowOf(name);
  if (row.destination === "local") {
    const path = join(localDir(), row.name);
    if (!existsSync(path)) throw new HttpError(404, "Backup file is missing");
    return { path, cleanup: () => {} };
  }
  mkdirSync(localDir(), { recursive: true });
  const path = join(localDir(), `.download-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await adapterFor(row.driver).getToFile(row.storage_key, path);
  return { path, cleanup: () => rmSync(path, { force: true }) };
}

export async function deleteBackup(name: string) {
  const row = rowOf(name);
  if (row.destination === "local") rmSync(join(localDir(), row.name), { force: true });
  else await adapterFor(row.driver).delete(row.storage_key);
  run(`DELETE FROM _sr_backups WHERE name = ?`, [name]);
}

/** Copies every table of the SQLite file at `tmp` into the live database, in one transaction. */
function restoreDatabase(tmp: string) {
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
        for (const o of all<{ sql: string }>(`SELECT sql FROM b.sqlite_master WHERE type IN ('index', 'trigger', 'view') AND sql IS NOT NULL AND tbl_name NOT LIKE '_sr_fts_%' AND name NOT LIKE '_sr_fts_%'`)) db.exec(o.sql);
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
  }
  // A backup of an older version lacks the tables and columns added since.
  bootstrapSystemTables();
  bootstrapCollabTables();
  bootstrapAutomationTables();
  // Everything in memory came from the old data: reload it.
  clearSettingsCache();
  sealStoredSecrets();
  loadRegistry();
  loadRoles();
  cache.clear();
  ensureIndexes();
  db.exec(`DELETE FROM _sr_fts_meta`);
  for (const m of listModels()) if (m.search.enabled) reindex(m);
  emitSchemaChange();
}

/** A storage key from an archive is only written back if it is a plain relative path. */
const safeKey = (key: string) => !!key && !key.startsWith("/") && !key.includes("\\") && !key.split("/").some((part) => part === ".." || part === "") && !/^[a-zA-Z]:/.test(key);

/**
 * Replaces the live data with a backup's: the database, the media files or both, as the backup
 * holds. A safety backup of the same content is taken first.
 */
export const restoreBackup = (name: string) => track(restoreNow(name));

async function restoreNow(name: string) {
  const row = rowOf(name);
  const content: BackupContent = row.content ?? "db";
  mkdirSync(localDir(), { recursive: true });
  // Work from a local file (backups in S3/R2 are streamed down first).
  const { path: source, cleanup } = await backupFile(name);

  const tmpDb = join(localDir(), `.restore-${Date.now()}.db`);
  try {
    let manifest: { content: BackupContent; media: MediaEntry[] } | null = null;
    if (content === "db") {
      const head = readFileSync(source).subarray(0, 16).toString("latin1");
      if (head !== "SQLite format 3\u0000") throw new HttpError(400, "Not a SQLite database");
    } else {
      // First pass: check the archive and pull out the manifest and the database.
      let hasDb = false;
      await readTarGz(source, (entryName, data) => {
        if (entryName === "manifest.json") manifest = JSON.parse(data.toString("utf8"));
        else if (entryName === "stingray.db") {
          writeFileSync(tmpDb, data);
          hasDb = true;
        }
      }).catch((error) => {
        throw new HttpError(400, `The backup archive is damaged: ${(error as Error).message}`);
      });
      if (!manifest) throw new HttpError(400, "The backup archive has no manifest");
      if (content === "both" && !hasDb) throw new HttpError(400, "The backup archive has no database");
    }

    const safety = await createBackup("safety", content);
    if (content === "db") restoreDatabase(source);
    else if (content === "both") restoreDatabase(tmpDb);

    let files = 0;
    if (manifest) {
      const byKey = new Map((manifest as { media: MediaEntry[] }).media.map((m) => [m.key, m]));
      await readTarGz(source, async (entryName, data) => {
        if (!entryName.startsWith("media/")) return;
        const key = entryName.slice("media/".length);
        const entry = byKey.get(key);
        if (!entry || !safeKey(key)) return;
        // Back to the driver that held it; if that driver is no longer set up, the current one.
        let adapter;
        try {
          adapter = adapterFor(entry.driver);
        } catch {
          adapter = adapterFor();
        }
        const mime = get<{ mime: string }>(`SELECT mime FROM _sr_media WHERE storage_key = ?`, [key])?.mime ?? "application/octet-stream";
        await adapter.put(key, data, mime);
        files++;
      });
      // Resized variants were made from the old files.
      rmSync(resolve(config.mediaDir, ".cache"), { recursive: true, force: true });
    }
    return { restored: name, content, files, safetyBackup: (safety as any)?.name };
  } finally {
    rmSync(tmpDb, { force: true });
    cleanup();
  }
}

/** Timer: an automatic backup when the interval has passed since the last one. */
export async function runScheduledBackup() {
  const s = loadBackupSettings();
  if (!s.enabled || isStopping()) return null;
  const last = get<{ created_at: string }>(`SELECT created_at FROM _sr_backups WHERE kind = 'auto' ORDER BY created_at DESC LIMIT 1`);
  if (last && Date.now() - new Date(last.created_at).getTime() < s.intervalHours * 3600_000) return null;
  return createBackup("auto");
}
