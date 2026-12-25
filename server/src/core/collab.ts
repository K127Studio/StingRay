import { all, db, get, run, now } from "./db.js";
import { isAdmin } from "./permissions.js";
import { HttpError, type RequestContext } from "./types.js";

/**
 * Collaboration: edit locks (one person edits a record at a time in the admin) and comments
 * on records. Locks expire on their own, the editor renews them while it stays open.
 */

export const LOCK_TTL_MS = 90_000;

export function bootstrapCollabTables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _sr_locks (
      model TEXT NOT NULL,
      record_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      email TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY (model, record_id)
    );
    CREATE TABLE IF NOT EXISTS _sr_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model TEXT NOT NULL,
      record_id TEXT NOT NULL,
      user_id INTEGER,
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'comment',
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS _sr_comments_record ON _sr_comments(model, record_id);
  `);
}

interface LockRow {
  user_id: number;
  email: string;
  expires_at: string;
}

/** The lock held on a record, if it has not expired. */
export function lockHolder(model: string, id: string | number): LockRow | null {
  const row = get<LockRow>(`SELECT user_id, email, expires_at FROM _sr_locks WHERE model = ? AND record_id = ?`, [model, String(id)]);
  return row && row.expires_at > now() ? row : null;
}

/**
 * Takes or renews the lock. Someone else's live lock is reported, not taken, unless `force`
 * (the admin chose "Take over").
 */
export function acquireLock(ctx: RequestContext, model: string, id: string | number, force = false) {
  if (!ctx.user) throw new HttpError(400, "Locks need a signed-in user");
  const holder = lockHolder(model, id);
  if (holder && holder.user_id !== ctx.user.id && !force) return { locked: false, holder: { email: holder.email, expiresAt: holder.expires_at } };
  const expires = new Date(Date.now() + LOCK_TTL_MS).toISOString();
  run(
    `INSERT INTO _sr_locks (model, record_id, user_id, email, expires_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(model, record_id) DO UPDATE SET user_id = excluded.user_id, email = excluded.email, expires_at = excluded.expires_at`,
    [model, String(id), ctx.user.id, ctx.user.email, expires],
  );
  return { locked: true, expiresAt: expires, tookOver: !!holder && holder.user_id !== ctx.user.id };
}

export function releaseLock(ctx: RequestContext, model: string, id: string | number) {
  run(`DELETE FROM _sr_locks WHERE model = ? AND record_id = ? AND user_id = ?`, [model, String(id), ctx.user?.id ?? -1]);
}

/** Signed-in users cannot write a record someone else holds. API keys and system jobs are not blocked. */
export function assertNotLocked(ctx: RequestContext, model: string, id: string | number) {
  if (ctx.kind !== "user" || !ctx.user) return;
  const holder = lockHolder(model, id);
  if (holder && holder.user_id !== ctx.user.id) throw new HttpError(423, `${holder.email} is editing this record`, { lockedBy: holder.email, expiresAt: holder.expires_at });
}

/* ----------------------------------------------------------------- comments */

export function listComments(model: string, id: string | number) {
  return all(`SELECT * FROM _sr_comments WHERE model = ? AND record_id = ? ORDER BY id ASC`, [model, String(id)]).map((c) => ({ ...c, resolved: !!c.resolved }));
}

export function addComment(ctx: RequestContext, model: string, id: string | number, body: string, kind: "comment" | "review" = "comment") {
  const text = String(body ?? "").trim();
  if (!text) throw new HttpError(400, "Comment is empty");
  if (text.length > 5000) throw new HttpError(400, "Comment too long (max 5000 characters)");
  const author = ctx.user?.email ?? (ctx.apiKey ? `api-key:${ctx.apiKey.name}` : "system");
  const res = run(`INSERT INTO _sr_comments (model, record_id, user_id, author, body, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
    model,
    String(id),
    ctx.user?.id ?? null,
    author,
    text,
    kind,
    now(),
  ]);
  return get(`SELECT * FROM _sr_comments WHERE id = ?`, [Number(res.lastInsertRowid)]);
}

/** The model a comment is on, to check who may touch it. */
export function commentTarget(id: number) {
  const row = get<{ model: string; record_id: string }>(`SELECT model, record_id FROM _sr_comments WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, "Comment not found");
  return row;
}

export function resolveComment(id: number, resolved: boolean) {
  run(`UPDATE _sr_comments SET resolved = ? WHERE id = ?`, [resolved ? 1 : 0, id]);
}

export function deleteComment(ctx: RequestContext, id: number) {
  const row = get<{ user_id: number | null }>(`SELECT user_id FROM _sr_comments WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, "Comment not found");
  if (!isAdmin(ctx) && row.user_id !== ctx.user?.id) throw new HttpError(403, "Only the author or an admin can delete a comment");
  run(`DELETE FROM _sr_comments WHERE id = ?`, [id]);
}
