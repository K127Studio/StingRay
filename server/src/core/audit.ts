import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { S3Adapter } from "./media.js";
import { logStorageConfig } from "./security.js";
import { HttpError } from "./types.js";

/**
 * The activity log: one JSON line per sensitive operation (logins, 2FA, every admin write), when
 * Settings → Security → Activity log is on. Same storage choice as media: local folder, S3 or R2.
 *
 * Local: appended to data/logs/YYYY-MM-DD.log. Object storage cannot append, and read-modify-write
 * (as in the Hanuman log) races between processes: lines are batched and each batch is its own object,
 * <prefix>/YYYY-MM-DD/<time>-<random>.jsonl, flushed every few seconds. Use a private bucket.
 *
 * Logging never fails the operation it describes. Fields that look like secrets are dropped.
 */

export interface AuditMeta {
  actor?: { id?: number | string | null; email?: string | null; role?: string | null } | null;
  ip?: string | null;
  userAgent?: string | null;
  /** "extension": an extension wrote the line, and who did it is what the extension says. */
  source?: "extension";
}

export interface AuditEntry {
  at: string;
  action: string;
  actor: string;
  ip: string;
  ua: string;
  details?: Record<string, unknown>;
  source?: "extension";
}

const LOCAL_DIR = resolve(process.env.STINGRAY_LOGS_DIR ?? "data/logs");
const SECRET_KEY = /pass|secret|token|key|code|cookie|authorization/i;
const FLUSH_MS = 5_000;
const MAX_BATCH = 200;
const RECENT = 200;

const recent: AuditEntry[] = [];
let batch: string[] = [];
let timer: NodeJS.Timeout | null = null;
let lastError: { at: string; message: string } | null = null;

function clean(details?: Record<string, unknown>) {
  if (!details) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (v === undefined || v === null || v === "" || SECRET_KEY.test(k)) continue;
    const text = typeof v === "string" ? v : JSON.stringify(v);
    out[k] = text.length > 300 ? `${text.slice(0, 300)}…` : v;
  }
  return Object.keys(out).length ? out : undefined;
}

function storageAdapter() {
  const cfg = logStorageConfig();
  if (cfg.driver === "local") return null;
  return { adapter: new S3Adapter(cfg.driver, cfg.storage), prefix: cfg.storage.prefix };
}

async function flush() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!batch.length) return;
  const lines = batch;
  batch = [];
  try {
    const target = storageAdapter();
    if (!target) return;
    const at = new Date().toISOString();
    const key = `${target.prefix ? `${target.prefix}/` : ""}${at.slice(0, 10)}/${at.replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.jsonl`;
    await target.adapter.put(key, Buffer.from(lines.join("\n") + "\n"), "application/x-ndjson");
    lastError = null;
  } catch (error) {
    lastError = { at: new Date().toISOString(), message: (error as Error).message };
    console.error("[stingray] activity log upload failed:", lastError.message);
    // Kept for the next flush rather than lost; capped so a dead bucket cannot grow memory forever.
    batch = [...lines, ...batch].slice(-5_000);
  }
}

/** Records one operation. Never throws. */
export function audit(action: string, details?: Record<string, unknown>, meta: AuditMeta = {}) {
  try {
    const cfg = logStorageConfig();
    if (!cfg.enabled) return;
    const a = meta.actor;
    const entry: AuditEntry = {
      at: new Date().toISOString(),
      action,
      actor: a && (a.email || a.id) ? `${a.email ?? "?"} (#${a.id ?? "?"}${a.role ? ` ${a.role}` : ""})` : "anonymous",
      ip: meta.ip || "unknown",
      ua: (meta.userAgent || "unknown").slice(0, 200),
      details: clean(details),
      ...(meta.source && { source: meta.source }),
    };
    recent.unshift(entry);
    recent.length = Math.min(recent.length, RECENT);
    const line = JSON.stringify(entry);
    if (cfg.driver === "local") {
      mkdirSync(LOCAL_DIR, { recursive: true });
      appendFileSync(join(LOCAL_DIR, `${entry.at.slice(0, 10)}.log`), line + "\n");
      return;
    }
    batch.push(line);
    if (batch.length >= MAX_BATCH) void flush();
    else timer ??= setTimeout(() => void flush(), FLUSH_MS);
  } catch (error) {
    console.error("[stingray] activity log failed:", (error as Error).message);
  }
}

export const recentAudit = () => [...recent];
export const auditStatus = () => ({ pending: batch.length, lastError, localDir: LOCAL_DIR });
export const flushAudit = flush;

/** Writes one test object (or line) where the log goes, so a wrong bucket shows up before it matters. */
export async function testLogStorage() {
  const cfg = logStorageConfig();
  const at = new Date().toISOString();
  const line = JSON.stringify({ at, action: "LOG_STORAGE_TEST" }) + "\n";
  if (cfg.driver === "local") {
    mkdirSync(LOCAL_DIR, { recursive: true });
    appendFileSync(join(LOCAL_DIR, `${at.slice(0, 10)}.log`), line);
    return { ok: true, where: join(LOCAL_DIR, `${at.slice(0, 10)}.log`) };
  }
  const { storage } = cfg;
  if (!storage.endpoint || !storage.bucket || !storage.accessKeyId || !storage.secretAccessKey) throw new HttpError(400, "Fill endpoint, bucket, access key and secret key first");
  const key = `${storage.prefix ? `${storage.prefix}/` : ""}_stingray-test.jsonl`;
  await new S3Adapter(cfg.driver, storage).put(key, Buffer.from(line), "application/x-ndjson");
  return { ok: true, where: `${cfg.driver}://${storage.bucket}/${key}` };
}

process.once("beforeExit", () => void flush());
