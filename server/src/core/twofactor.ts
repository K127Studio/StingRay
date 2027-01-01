import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { Secret, TOTP } from "otpauth";
import QRCode from "qrcode";
import { audit, type AuditMeta } from "./audit.js";
import { getOne, run, now } from "../lib/db/index.js";
import { sendEmail } from "./email/send.js";
import { canSendEmail } from "./email/store.js";
import { decryptSecret, encryptSecret } from "./secret.js";
import { loadSecurity } from "./security.js";
import { HttpError } from "./types.js";

/**
 * Two-factor auth. After the password (or OAuth), the user gets a challenge instead of tokens:
 *   - enrolled with an authenticator app (TOTP): the 6-digit code from the app;
 *   - enrolled with email: a 6-digit code sent with the email settings (only when email can send);
 *   - not enrolled but required by the policy: enrolment first (QR for the app, or a code by email).
 * Any one-time recovery code works in place of a code. The TOTP secret is random per user and
 * stored encrypted (Hanuman derives it from a master key; here it can be reset one user at a time).
 */

export type TwoFactorMethod = "totp" | "email";
type Purpose = "login" | "enrol" | "setup";

interface UserRow {
  id: number;
  email: string;
  role: string;
  disabled: number;
  two_factor_method: TwoFactorMethod | null;
  totp_secret: string | null;
  recovery_codes: string | null;
}
interface ChallengeRow {
  id: string;
  user_id: number;
  purpose: Purpose;
  method: TwoFactorMethod | null;
  code_hash: string | null;
  pending_secret: string | null;
  attempts: number;
  sent_at: string | null;
  expires_at: string;
}

const CHALLENGE_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
const RESEND_MS = 30_000;
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Methods a user may pick right now: allowed by the policy, and email only when Stingray can send mail. */
export function availableMethods(): TwoFactorMethod[] {
  const { methods } = loadSecurity().twoFactor;
  const out: TwoFactorMethod[] = [];
  if (methods.totp) out.push("totp");
  if (methods.email && canSendEmail()) out.push("email");
  return out;
}

export function isRequiredFor(role: string) {
  const { policy } = loadSecurity().twoFactor;
  return policy === "everyone" || (policy === "admins" && role === "admin");
}

const maskEmail = (email: string) => email.replace(/^(.)(.*)(@.*)$/, (_, a, b, c) => `${a}${"•".repeat(Math.min(b.length, 6))}${c}`);

function totpFor(email: string, secretBase32: string) {
  return new TOTP({ issuer: loadSecurity().twoFactor.issuer, label: email, secret: Secret.fromBase32(secretBase32) });
}

async function createChallenge(userId: number, purpose: Purpose, method: TwoFactorMethod | null) {
  await run(`DELETE FROM _sr_2fa_challenges WHERE expires_at < ? OR (user_id = ? AND purpose = ?)`, [now(), userId, purpose]);
  const id = randomBytes(24).toString("base64url");
  await run(`INSERT INTO _sr_2fa_challenges (id, user_id, purpose, method, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [
    id, userId, purpose, method, new Date(Date.now() + CHALLENGE_TTL_MS).toISOString(), now(),
  ]);
  return id;
}

async function loadChallenge(id: string, purposes: Purpose[]) {
  const ch = await getOne<ChallengeRow>(`SELECT * FROM _sr_2fa_challenges WHERE id = ?`, [String(id ?? "")]);
  if (!ch || ch.expires_at < now() || !purposes.includes(ch.purpose)) throw new HttpError(401, "This sign-in step expired: sign in again");
  const user = await getOne<UserRow>(`SELECT * FROM _sr_users WHERE id = ?`, [ch.user_id]);
  if (!user || user.disabled) throw new HttpError(401, "User disabled");
  return { ch, user };
}

async function sendEmailCode(ch: ChallengeRow, user: UserRow) {
  if (!canSendEmail()) throw new HttpError(409, "Email codes are unavailable: email is not configured. Use a recovery code or ask an admin to reset your 2FA.");
  if (ch.sent_at && Date.now() - Date.parse(ch.sent_at) < RESEND_MS) throw new HttpError(429, "Wait a few seconds before asking for another code");
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const { changes } = await run(`UPDATE _sr_2fa_challenges SET code_hash = ?, sent_at = ?, method = 'email' WHERE id = ? AND COALESCE(sent_at, '') = ?`, [hash(`${ch.id}:${code}`), now(), ch.id, ch.sent_at ?? ""]);
  if (!changes) throw new HttpError(429, "Wait a few seconds before asking for another code");
  await sendEmail({
    to: user.email,
    subject: `Your Stingray code: ${code}`,
    body: `Your Stingray verification code is ${code}.\n\nIt expires in 10 minutes. If you did not try to sign in, change your password.`,
  });
  return { sentTo: maskEmail(user.email) };
}

/** What sign-in returns when a second step is needed, or null when the password is enough. */
export async function gate(user: UserRow | { id: number }, meta: AuditMeta = {}) {
  const u = (await getOne<UserRow>(`SELECT * FROM _sr_users WHERE id = ?`, [user.id]))!;
  const { policy } = loadSecurity().twoFactor;
  if (policy === "off") return null;
  if (u.two_factor_method) {
    const id = await createChallenge(u.id, "login", u.two_factor_method);
    const base = { twoFactorRequired: true as const, challenge: id, method: u.two_factor_method, enrol: false };
    if (u.two_factor_method === "email") {
      try {
        return { ...base, ...(await sendEmailCode((await getOne<ChallengeRow>(`SELECT * FROM _sr_2fa_challenges WHERE id = ?`, [id]))!, u)) };
      } catch (error) {
        return { ...base, emailError: (error as Error).message };
      }
    }
    return base;
  }
  if (!isRequiredFor(u.role)) return null;
  const methods = availableMethods();
  if (!methods.length) {
    audit("2FA_SKIPPED", { email: u.email, reason: "no method available" }, meta);
    return null; // a policy nobody can satisfy must not lock everyone out
  }
  return { twoFactorRequired: true as const, challenge: await createChallenge(u.id, "enrol", null), enrol: true, methods };
}

/** Starts enrolment with a method: the QR for an app, or a code by email. */
export async function startEnrolment(challengeId: string, method: TwoFactorMethod) {
  const { ch, user } = await loadChallenge(challengeId, ["enrol", "setup"]);
  if (!availableMethods().includes(method)) throw new HttpError(400, `${method === "email" ? "Email codes" : "Authenticator apps"} are not available`);
  await run(`UPDATE _sr_2fa_challenges SET method = ?, code_hash = NULL, pending_secret = NULL, sent_at = NULL WHERE id = ?`, [method, ch.id]);
  if (method === "email") return { method, ...(await sendEmailCode({ ...ch, method, sent_at: null }, user)) };
  const secret = new Secret({ size: 20 });
  await run(`UPDATE _sr_2fa_challenges SET pending_secret = ? WHERE id = ?`, [encryptSecret(secret.base32), ch.id]);
  const uri = totpFor(user.email, secret.base32).toString();
  return { method, uri, key: secret.base32, qr: await QRCode.toString(uri, { type: "svg", margin: 1, errorCorrectionLevel: "M" }) };
}

export async function resendCode(challengeId: string) {
  const { ch, user } = await loadChallenge(challengeId, ["login", "enrol", "setup"]);
  if (ch.method !== "email") throw new HttpError(400, "This step does not use email codes");
  return sendEmailCode(ch, user);
}

function newRecoveryCodes() {
  const codes = Array.from({ length: 10 }, () => randomBytes(5).toString("hex").replace(/(.{5})/, "$1-"));
  return { codes, stored: JSON.stringify(codes.map((c) => hash(c))) };
}

async function useRecoveryCode(user: UserRow, code: string) {
  const list: string[] = user.recovery_codes ? JSON.parse(user.recovery_codes) : [];
  const h = hash(code.trim().toLowerCase());
  const i = list.findIndex((x) => same(x, h));
  if (i < 0) return false;
  list.splice(i, 1);
  // Only from the list it was found in: the same code sent twice at once counts once.
  return (await run(`UPDATE _sr_users SET recovery_codes = ? WHERE id = ? AND recovery_codes = ?`, [JSON.stringify(list), user.id, user.recovery_codes])).changes > 0;
}

function checkCode(ch: ChallengeRow, user: UserRow, code: string, secretBase32: string | null) {
  const c = code.replace(/\s/g, "");
  if (ch.method === "email") return !!ch.code_hash && /^\d{6}$/.test(c) && same(ch.code_hash, hash(`${ch.id}:${c}`));
  if (ch.method === "totp" && secretBase32) return /^\d{6}$/.test(c) && totpFor(user.email, secretBase32).validate({ token: c, window: 1 }) !== null;
  return false;
}

/**
 * Checks the code of a challenge. Login: the enrolled method or a recovery code. Enrol/setup:
 * the code for the method just started, which then becomes the user's 2FA (with fresh recovery codes).
 */
export async function verify(challengeId: string, code: string, meta: AuditMeta = {}) {
  const { ch, user } = await loadChallenge(challengeId, ["login", "enrol", "setup"]);
  const m = { ...meta, actor: { id: user.id, email: user.email, role: user.role } };
  // Counted before looking at the code: many sent together cannot all find the count still low.
  const counted = await run(`UPDATE _sr_2fa_challenges SET attempts = attempts + 1 WHERE id = ? AND attempts < ?`, [ch.id, MAX_ATTEMPTS]);
  if (!counted.changes) throw new HttpError(429, "Too many wrong codes: sign in again");
  const secret = ch.purpose === "login" ? decryptSecret(user.totp_secret) : decryptSecret(ch.pending_secret);
  let ok = checkCode(ch, user, String(code ?? ""), secret);
  let usedRecovery = false;
  if (!ok && ch.purpose === "login" && await useRecoveryCode(user, String(code ?? ""))) ok = usedRecovery = true;
  if (!ok) {
    audit("2FA_FAILED", { purpose: ch.purpose, method: ch.method }, m);
    throw new HttpError(401, ch.attempts + 1 >= MAX_ATTEMPTS ? "Too many wrong codes: sign in again" : "Wrong code");
  }
  if (!(await run(`DELETE FROM _sr_2fa_challenges WHERE id = ?`, [ch.id])).changes) throw new HttpError(401, "This sign-in step expired: sign in again");
  if (ch.purpose === "login") {
    audit(usedRecovery ? "2FA_RECOVERY_CODE_USED" : "2FA_OK", { method: ch.method }, m);
    return { user, purpose: ch.purpose, recoveryCodes: undefined as string[] | undefined };
  }
  if (!ch.method) throw new HttpError(400, "Choose a method first");
  const recovery = newRecoveryCodes();
  await run(`UPDATE _sr_users SET two_factor_method = ?, totp_secret = ?, recovery_codes = ?, two_factor_enabled_at = ? WHERE id = ?`, [
    ch.method, ch.method === "totp" ? ch.pending_secret : null, recovery.stored, now(), user.id,
  ]);
  audit("2FA_ENABLED", { method: ch.method }, m);
  return { user, purpose: ch.purpose, recoveryCodes: recovery.codes };
}

/** Self-service setup for a signed-in user: a "setup" challenge, then startEnrolment/verify as at sign-in. */
export const beginSetup = (userId: number) => createChallenge(userId, "setup", null);

export async function status(userId: number) {
  const u = (await getOne<UserRow & { two_factor_enabled_at: string | null }>(`SELECT * FROM _sr_users WHERE id = ?`, [userId]))!;
  const s = loadSecurity().twoFactor;
  return {
    enabled: !!u.two_factor_method,
    method: u.two_factor_method,
    enabledAt: u.two_factor_enabled_at,
    recoveryCodesLeft: u.recovery_codes ? (JSON.parse(u.recovery_codes) as string[]).length : 0,
    required: s.policy !== "off" && isRequiredFor(u.role),
    policy: s.policy,
    availableMethods: availableMethods(),
  };
}

/** The user turns 2FA off: needs a current code or a recovery code, and the policy must allow it. */
export async function disableOwn(userId: number, code: string, meta: AuditMeta = {}) {
  const u = (await getOne<UserRow>(`SELECT * FROM _sr_users WHERE id = ?`, [userId]))!;
  if (!u.two_factor_method) return status(userId);
  if (isRequiredFor(u.role) && loadSecurity().twoFactor.policy !== "off") throw new HttpError(403, "Two-factor auth is required for your role");
  const ok = (u.two_factor_method === "totp" && checkCode({ method: "totp" } as ChallengeRow, u, code, decryptSecret(u.totp_secret))) || await useRecoveryCode(u, code);
  if (!ok) throw new HttpError(401, u.two_factor_method === "email" ? "Enter a recovery code to turn off email 2FA" : "Wrong code");
  await clear(userId);
  audit("2FA_DISABLED", {}, meta);
  return status(userId);
}

export async function regenerateRecoveryCodes(userId: number, meta: AuditMeta = {}) {
  const u = (await getOne<UserRow>(`SELECT * FROM _sr_users WHERE id = ?`, [userId]))!;
  if (!u.two_factor_method) throw new HttpError(400, "Two-factor auth is not enabled");
  const r = newRecoveryCodes();
  await run(`UPDATE _sr_users SET recovery_codes = ? WHERE id = ?`, [r.stored, userId]);
  audit("2FA_RECOVERY_CODES_REGENERATED", {}, meta);
  return r.codes;
}

async function clear(userId: number) {
  await run(`UPDATE _sr_users SET two_factor_method = NULL, totp_secret = NULL, recovery_codes = NULL, two_factor_enabled_at = NULL WHERE id = ?`, [userId]);
  await run(`DELETE FROM _sr_2fa_challenges WHERE user_id = ?`, [userId]);
}

/** Admin: removes a user's 2FA (lost phone) and ends their sessions; they enrol again at next sign-in if required. */
export async function adminReset(userId: number, meta: AuditMeta = {}) {
  const u = await getOne<UserRow>(`SELECT * FROM _sr_users WHERE id = ?`, [userId]);
  if (!u) throw new HttpError(404, "User not found");
  await clear(userId);
  await run(`UPDATE _sr_refresh_tokens SET revoked = 1 WHERE user_id = ?`, [userId]);
  audit("2FA_RESET_BY_ADMIN", { userId, email: u.email }, meta);
  return { ok: true };
}
