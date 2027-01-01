import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { config } from "../config.js";
import { bootstrapAutomationTables } from "./automations.js";
import { cache } from "./cache.js";
import { bootstrapCollabTables } from "./collab.js";
import { currentDatabase, database, getAll, getOne, now, run } from "../lib/db/index.js";
import { isResting, track } from "./lifecycle.js";
import { adapterFor } from "./media.js";
import { loadRoles } from "./permissions.js";
import { copyDatabase } from "./copy.js";
import { openSqlite, type SqliteDatabase } from "../lib/db/sqlite.js";
import { emitSchemaChange, listModels, loadRegistry } from "./registry.js";
import { ensureIndexes } from "./schema.js";
import { reindexAll } from "./search.js";
import { sealStoredSecrets } from "./settingsecrets.js";
import { bootstrapSystemTables, createTables, getSetting, loadSettings, setSetting } from "./system.js";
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
const localDir = () => resolve(config.dataDir, "backups");
const NAME = /^stingray-\d{8}-\d{6}-(auto|manual|safety)(\.db|-media\.tar\.gz|-full\.tar\.gz)$/;
// Never restored: the list of backups itself must survive a restore.
const KEEP_LIVE = new Set(["_sr_backups"]);

/** Temporary files of a backup, download or restore that a crash or forced stop cut short. */
export function removeLeftovers() {
  if (!existsSync(localDir())) return;
  for (const f of readdirSync(localDir())) if (/^\.(partial|download|restore)-/.test(f)) rmSync(join(localDir(), f), { force: true });
}

export async function bootstrapBackupTables() {
  await createTables(`CREATE TABLE IF NOT EXISTS _sr_backups (
    name TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    destination TEXT NOT NULL,
    driver TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`);
  await database.addColumn("_sr_backups", "content", "TEXT NOT NULL DEFAULT 'db'");
}

export function loadBackupSettings(): BackupSettings {
  return { ...DEFAULTS, ...(getSetting<Partial<BackupSettings>>("backups") ?? {}) };
}

export async function saveBackupSettings(input: Partial<BackupSettings>) {
  const next: BackupSettings = {
    enabled: !!input.enabled,
    intervalHours: Math.min(Math.max(Number(input.intervalHours) || 24, 1), 24 * 30),
    keep: Math.min(Math.max(Math.round(Number(input.keep) || 7), 1), 365),
    destination: input.destination === "storage" ? "storage" : "local",
    content: contentOf(input.content),
  };
  await setSetting("backups", next);
  return next;
}

export async function listBackups() {
  return await getAll(`SELECT * FROM _sr_backups ORDER BY created_at DESC`);
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

interface MediaEntry {
  id: number;
  key: string;
  driver: string;
}

/** The whole database in a SQLite file, whichever holds it: a backup can go back in either. */
async function copyToFile(path: string) {
  const live = currentDatabase();
  if (live.kind === "sqlite") return (live as SqliteDatabase).backupTo(path);
  const file = openSqlite(path);
  try {
    await copyDatabase(live, file);
    // One file, without the journal beside it.
    await file.exec("PRAGMA journal_mode = DELETE");
  } finally {
    await file.close();
  }
}

/** Writes the .tar.gz: manifest, database copy (optional), then every media file. */
async function writeArchive(file: string, content: BackupContent) {
  const media = await getAll<{ id: number; storage_key: string; driver: string }>(`SELECT id, storage_key, driver FROM _sr_media ORDER BY id`);
  const entries: MediaEntry[] = [];
  const missing: number[] = [];
  const tar = new TarGzWriter(file);
  try {
    if (content === "both") {
      const tmp = `${file}.db`;
      rmSync(tmp, { force: true });
      await copyToFile(tmp);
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
    if (content === "db") await copyToFile(partial);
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
  await run(`INSERT INTO _sr_backups (name, kind, destination, driver, storage_key, size, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [name, kind, settings.destination, driver, key, size, content, now()]);
  if (kind === "auto") await prune(settings.keep);
  return getOne(`SELECT * FROM _sr_backups WHERE name = ?`, [name]);
}

async function prune(keep: number) {
  const autos = await getAll<{ name: string }>(`SELECT name FROM _sr_backups WHERE kind = 'auto' ORDER BY created_at DESC`);
  for (const b of autos.slice(keep)) await deleteBackup(b.name).catch((e) => console.warn("[stingray] backup prune:", e.message));
}

async function rowOf(name: string) {
  if (!NAME.test(name)) throw new HttpError(400, "Invalid backup name");
  const row = await getOne<{ name: string; destination: string; driver: string; storage_key: string; content: BackupContent }>(`SELECT * FROM _sr_backups WHERE name = ?`, [name]);
  if (!row) throw new HttpError(404, "Backup not found");
  return row;
}

/**
 * The backup as a file on this server, for download and restore. Backups in S3/R2 are streamed to a
 * temporary file; call cleanup() when done with it.
 */
export async function backupFile(name: string): Promise<{ path: string; cleanup: () => void }> {
  const row = await rowOf(name);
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
  const row = await rowOf(name);
  if (row.destination === "local") rmSync(join(localDir(), row.name), { force: true });
  else await adapterFor(row.driver).delete(row.storage_key);
  await run(`DELETE FROM _sr_backups WHERE name = ?`, [name]);
}

/** Puts the content of a SQLite file in place of the live data, whichever database holds it. */
async function restoreDatabase(file: string) {
  try {
    const live = currentDatabase();
    if (live.kind === "sqlite") await (live as SqliteDatabase).restoreFrom(file, KEEP_LIVE);
    else {
      const backup = openSqlite(file, { readOnly: true });
      try {
        await copyDatabase(backup, live, { replace: KEEP_LIVE });
      } finally {
        await backup.close();
      }
    }
  } catch (error) {
    if ((error as any).damaged) throw new HttpError(400, (error as Error).message);
    if ((error as any).broken) throw new HttpError(409, (error as Error).message, (error as any).broken);
    throw error;
  }
  await reloadDatabase();
}

/** After the data was replaced from outside: everything in memory came from the old one. */
export async function reloadDatabase() {
  // Data of an older version lacks the tables and columns added since.
  await bootstrapSystemTables();
  await bootstrapCollabTables();
  await bootstrapAutomationTables();
  await loadSettings();
  await sealStoredSecrets();
  await loadRegistry();
  await loadRoles();
  cache.clear();
  await ensureIndexes();
  await reindexAll();
  await emitSchemaChange();
}

/** A storage key from an archive is only written back if it is a plain relative path. */
const safeKey = (key: string) => !!key && !key.startsWith("/") && !key.includes("\\") && !key.split("/").some((part) => part === ".." || part === "") && !/^[a-zA-Z]:/.test(key);

/**
 * Replaces the live data with a backup's: the database, the media files or both, as the backup
 * holds. A safety backup of the same content is taken first.
 */
export const restoreBackup = (name: string) => track(restoreNow(name));

async function restoreNow(name: string) {
  const row = await rowOf(name);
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
    if (content === "db") await restoreDatabase(source);
    else if (content === "both") await restoreDatabase(tmpDb);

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
        const mime = (await getOne<{ mime: string }>(`SELECT mime FROM _sr_media WHERE storage_key = ?`, [key]))?.mime ?? "application/octet-stream";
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
  if (!s.enabled || isResting()) return null;
  const last = await getOne<{ created_at: string }>(`SELECT created_at FROM _sr_backups WHERE kind = 'auto' ORDER BY created_at DESC LIMIT 1`);
  if (last && Date.now() - new Date(last.created_at).getTime() < s.intervalHours * 3600_000) return null;
  return createBackup("auto");
}
