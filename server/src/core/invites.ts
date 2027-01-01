import { randomBytes } from "node:crypto";
import { PANEL, publicLink } from "../config.js";
import { hashPassword, sha256 } from "./auth.js";
import { getOne, run, now, insert, database } from "../lib/db/index.js";
import { sendEmail } from "./email/send.js";
import { canSendEmail } from "./email/store.js";
import { assertCanAssign, assertCanManage } from "./permissions.js";
import { HttpError, type RequestContext } from "./types.js";

/**
 * Invitations: an administrator enters an email and a role; Stingray creates the user without a password
 * and sends a link (valid 7 days) where they choose one. Without email configured the admin gets the
 * link to pass on. The token is stored hashed, like password resets.
 */

const INVITE_TTL_MS = 7 * 24 * 3600_000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function inviteLink(token: string) {
  return publicLink(`${PANEL}/accept-invite#token=${encodeURIComponent(token)}`);
}

async function deliver(email: string, role: string, invitedBy: string, token: string) {
  const link = inviteLink(token);
  if (!canSendEmail()) return { link, emailed: false, emailError: "Email is not configured: share the link yourself." };
  try {
    await sendEmail({
      to: email,
      subject: "You are invited to Stingray",
      body: `${invitedBy} invited you to the Stingray panel as ${role}.\n\nChoose your password here (the link is valid for 7 days):\n${link}\n\nIf you were not expecting this, ignore this email.`,
    });
    return { link, emailed: true };
  } catch (error) {
    return { link, emailed: false, emailError: (error as Error).message };
  }
}

async function newToken(userId: number) {
  const token = randomBytes(32).toString("base64url");
  await run(`UPDATE _sr_users SET reset_token = ?, reset_expires = ?, invited_at = ? WHERE id = ?`, [sha256(token), new Date(Date.now() + INVITE_TTL_MS).toISOString(), now(), userId]);
  return token;
}

export async function inviteUser(ctx: RequestContext, input: { email?: string; role?: string }) {
  const email = String(input.email ?? "").trim().toLowerCase();
  if (!EMAIL.test(email)) throw new HttpError(400, "A valid email is required");
  const role = String(input.role ?? "");
  assertCanAssign(ctx, role);
  if (await getOne(`SELECT 1 FROM _sr_users WHERE ${database.sql.sameText("email")}`, [email])) throw new HttpError(409, "A user with this email already exists");
  const id = await insert(`INSERT INTO _sr_users (email, role, provider, created_at) VALUES (?, ?, 'local', ?)`, [email, role, now()]);
  const sent = await deliver(email, role, ctx.user?.email ?? "An administrator", await newToken(id));
  return { id, email, role, ...sent };
}

/** New link for a user who has not accepted yet (the old one stops working). */
export async function resendInvite(ctx: RequestContext, userId: number) {
  const user = await getOne<{ email: string; role: string; password_hash: string | null; invited_at: string | null }>(`SELECT email, role, password_hash, invited_at FROM _sr_users WHERE id = ?`, [userId]);
  if (!user) throw new HttpError(404, "User not found");
  assertCanManage(ctx, user.role);
  if (user.password_hash) throw new HttpError(409, "This user already has a password");
  const sent = await deliver(user.email, user.role, ctx.user?.email ?? "An administrator", await newToken(userId));
  return { id: userId, email: user.email, ...sent };
}

/** Who an invite link is for, so the page can greet them before they choose a password. */
export async function inviteInfo(token: string) {
  const user = await getOne<{ email: string; role: string; reset_expires: string; password_hash: string | null; invited_at: string | null }>(
    `SELECT email, role, reset_expires, password_hash, invited_at FROM _sr_users WHERE reset_token = ?`,
    [sha256(String(token ?? ""))],
  );
  if (!user || !user.invited_at || user.password_hash || user.reset_expires < now()) throw new HttpError(400, "This invitation is invalid or has expired");
  return { email: user.email, role: user.role };
}

export async function acceptInvite(token: string, password: string) {
  const user = await getOne<{ id: number; email: string; reset_expires: string; password_hash: string | null; invited_at: string | null }>(
    `SELECT id, email, reset_expires, password_hash, invited_at FROM _sr_users WHERE reset_token = ?`,
    [sha256(String(token ?? ""))],
  );
  if (!user || !user.invited_at || user.password_hash || user.reset_expires < now()) throw new HttpError(400, "This invitation is invalid or has expired");
  const { changes } = await run(`UPDATE _sr_users SET password_hash = ?, reset_token = NULL, reset_expires = NULL WHERE id = ? AND reset_token = ?`, [hashPassword(String(password ?? "")), user.id, sha256(String(token ?? ""))]);
  if (!changes) throw new HttpError(400, "This invitation is invalid or has expired");
  return { email: user.email };
}
