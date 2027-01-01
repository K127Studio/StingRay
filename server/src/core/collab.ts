import { getAll, getOne, run, now, insert } from "../lib/db/index.js";
import { createTables } from "./system.js";
import { isAdmin } from "./permissions.js";
import { HttpError, type RequestContext } from "./types.js";

/**
 * Collaboration: edit locks (one person edits a record at a time in the admin) and comments
 * on records. Locks expire on their own, the editor renews them while it stays open.
 */

export const LOCK_TTL_MS = 90_000;

export async function bootstrapCollabTables() {
  await createTables(`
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
export async function lockHolder(model: string, id: string | number): Promise<LockRow | null> {
  const row = await getOne<LockRow>(`SELECT user_id, email, expires_at FROM _sr_locks WHERE model = ? AND record_id = ?`, [model, String(id)]);
  return row && row.expires_at > now() ? row : null;
}

/**
 * Takes or renews the lock. Someone else's live lock is reported, not taken, unless `force`
 * (the admin chose "Take over").
 */
export async function acquireLock(ctx: RequestContext, model: string, id: string | number, force = false): Promise<{ locked: boolean; holder?: { email: string; expiresAt: string }; expiresAt?: string; tookOver?: boolean }> {
  if (!ctx.user) throw new HttpError(400, "Locks need a signed-in user");
  const holder = await lockHolder(model, id);
  if (holder && holder.user_id !== ctx.user.id && !force) return { locked: false, holder: { email: holder.email, expiresAt: holder.expires_at } };
  const expires = new Date(Date.now() + LOCK_TTL_MS).toISOString();
  // Again in the write: somebody else may have taken it since.
  const { changes } = await run(
    `INSERT INTO _sr_locks (model, record_id, user_id, email, expires_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(model, record_id) DO UPDATE SET user_id = excluded.user_id, email = excluded.email, expires_at = excluded.expires_at
     ${force ? "" : "WHERE _sr_locks.user_id = excluded.user_id OR _sr_locks.expires_at < ?"}`,
    [model, String(id), ctx.user.id, ctx.user.email, expires, ...(force ? [] : [now()])],
  );
  if (!changes) return acquireLock(ctx, model, id);
  return { locked: true, expiresAt: expires, tookOver: !!holder && holder.user_id !== ctx.user.id };
}

export async function releaseLock(ctx: RequestContext, model: string, id: string | number) {
  await run(`DELETE FROM _sr_locks WHERE model = ? AND record_id = ? AND user_id = ?`, [model, String(id), ctx.user?.id ?? -1]);
}

/** Signed-in users cannot write a record someone else holds. API keys and system jobs are not blocked. */
export async function assertNotLocked(ctx: RequestContext, model: string, id: string | number) {
  if (ctx.kind !== "user" || !ctx.user) return;
  const holder = await lockHolder(model, id);
  if (holder && holder.user_id !== ctx.user.id) throw new HttpError(423, `${holder.email} is editing this record`, { lockedBy: holder.email, expiresAt: holder.expires_at });
}

/* ----------------------------------------------------------------- comments */

export async function listComments(model: string, id: string | number) {
  return (await getAll(`SELECT * FROM _sr_comments WHERE model = ? AND record_id = ? ORDER BY id ASC`, [model, String(id)])).map((c) => ({ ...c, resolved: !!c.resolved }));
}

export async function addComment(ctx: RequestContext, model: string, id: string | number, body: string, kind: "comment" | "review" = "comment") {
  const text = String(body ?? "").trim();
  if (!text) throw new HttpError(400, "Comment is empty");
  if (text.length > 5000) throw new HttpError(400, "Comment too long (max 5000 characters)");
  const author = ctx.user?.email ?? (ctx.apiKey ? `api-key:${ctx.apiKey.name}` : "system");
  const newId = await insert(`INSERT INTO _sr_comments (model, record_id, user_id, author, body, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
    model,
    String(id),
    ctx.user?.id ?? null,
    author,
    text,
    kind,
    now(),
  ]);
  return await getOne(`SELECT * FROM _sr_comments WHERE id = ?`, [newId]);
}

/** The model a comment is on, to check who may touch it. */
export async function commentTarget(id: number) {
  const row = await getOne<{ model: string; record_id: string }>(`SELECT model, record_id FROM _sr_comments WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, "Comment not found");
  return row;
}

export async function resolveComment(id: number, resolved: boolean) {
  await run(`UPDATE _sr_comments SET resolved = ? WHERE id = ?`, [resolved ? 1 : 0, id]);
}

export async function deleteComment(ctx: RequestContext, id: number) {
  const row = await getOne<{ user_id: number | null }>(`SELECT user_id FROM _sr_comments WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, "Comment not found");
  if (!isAdmin(ctx) && row.user_id !== ctx.user?.id) throw new HttpError(403, "Only the author or an admin can delete a comment");
  await run(`DELETE FROM _sr_comments WHERE id = ?`, [id]);
}
