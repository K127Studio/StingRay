import { createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import { get, run, now } from "./db.js";
import { getSetting } from "./system.js";
import { HttpError, type ApiKeyInfo, type RequestContext, type User } from "./types.js";

/* ----------------------------------------------------------------- passwords */

export function hashPassword(password: string) {
  if (password.length < 8) throw new HttpError(400, "Password must be at least 8 characters");
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function verifyPassword(password: string, stored: string | null) {
  if (!stored) return false;
  const [algo, n, salt, hash] = stored.split("$");
  if (algo !== "scrypt") return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = scryptSync(password, Buffer.from(salt, "base64url"), expected.length, { N: Number(n), r: 8, p: 1 });
  return timingSafeEqual(expected, actual);
}

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/* ----------------------------------------------------------------- JWT (HS256) */

const b64 = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url");

export function signJwt(payload: Record<string, unknown>, ttlSeconds = config.accessTokenTtl) {
  const iat = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ ...payload, iat, exp: iat + ttlSeconds, iss: "stingray" })}`;
  const sig = createHmac("sha256", config.jwtSecret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifyJwt(token: string): Record<string, any> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new HttpError(401, "Malformed token");
  const expected = createHmac("sha256", config.jwtSecret).update(`${parts[0]}.${parts[1]}`).digest();
  const actual = Buffer.from(parts[2], "base64url");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new HttpError(401, "Invalid token signature");
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
  if (header.alg !== "HS256") throw new HttpError(401, "Unsupported token algorithm");
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());
  if (typeof payload.exp !== "number" || payload.exp < Date.now() / 1000) throw new HttpError(401, "Token expired");
  return payload;
}

/* ----------------------------------------------------------------- sessions */

interface UserRow {
  id: number;
  email: string;
  role: string;
  password_hash: string | null;
  disabled: number;
}

export const publicUser = (u: UserRow | User) => ({ id: u.id, email: u.email, role: u.role });

function issueRefresh(userId: number, family: string = randomUUID()) {
  const token = randomBytes(48).toString("base64url");
  const expires = new Date(Date.now() + config.refreshTokenTtl * 1000).toISOString();
  run(`INSERT INTO _sr_refresh_tokens (token_hash, user_id, family, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`, [
    sha256(token),
    userId,
    family,
    expires,
    now(),
  ]);
  return token;
}

export function issueSession(user: UserRow | User, family?: string) {
  return {
    accessToken: signJwt({ sub: user.id, email: user.email, role: user.role }),
    refreshToken: issueRefresh(user.id, family),
    expiresIn: config.accessTokenTtl,
    user: publicUser(user),
  };
}

/** Checks email and password; the session (or the 2FA step) is decided by the caller. */
export function checkCredentials(email: string, password: string) {
  const user = get<UserRow>(`SELECT * FROM _sr_users WHERE email = ?`, [email]);
  if (!user || user.disabled || !verifyPassword(password, user.password_hash)) throw new HttpError(401, "Invalid email or password");
  return user;
}

export function markLogin(userId: number) {
  run(`UPDATE _sr_users SET last_login_at = ? WHERE id = ?`, [now(), userId]);
}

export function login(email: string, password: string) {
  const user = checkCredentials(email, password);
  markLogin(user.id);
  return issueSession(user);
}

export function register(email: string, password: string, role?: string) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, "Invalid email");
  if (get(`SELECT 1 FROM _sr_users WHERE email = ?`, [email])) throw new HttpError(409, "Email already registered");
  const finalRole = role ?? getSetting("auth").defaultRole ?? "authenticated";
  const res = run(`INSERT INTO _sr_users (email, password_hash, role, provider, created_at) VALUES (?, ?, ?, 'local', ?)`, [
    email,
    hashPassword(password),
    finalRole,
    now(),
  ]);
  return get<UserRow>(`SELECT * FROM _sr_users WHERE id = ?`, [Number(res.lastInsertRowid)])!;
}

/** Refresh token rotation with reuse detection: a revoked token used again kills its whole family. */
export function refresh(token: string) {
  const row = get<{ user_id: number; family: string; revoked: number; expires_at: string }>(
    `SELECT * FROM _sr_refresh_tokens WHERE token_hash = ?`,
    [sha256(token)],
  );
  if (!row) throw new HttpError(401, "Unknown refresh token");
  if (row.revoked) {
    run(`UPDATE _sr_refresh_tokens SET revoked = 1 WHERE family = ?`, [row.family]);
    throw new HttpError(401, "Refresh token reuse detected: session revoked");
  }
  if (row.expires_at < now()) throw new HttpError(401, "Refresh token expired");
  run(`UPDATE _sr_refresh_tokens SET revoked = 1 WHERE token_hash = ?`, [sha256(token)]);
  const user = get<UserRow>(`SELECT * FROM _sr_users WHERE id = ?`, [row.user_id]);
  if (!user || user.disabled) throw new HttpError(401, "User disabled");
  return issueSession(user, row.family);
}

export function logout(token: string) {
  const row = get<{ family: string }>(`SELECT family FROM _sr_refresh_tokens WHERE token_hash = ?`, [sha256(token)]);
  if (row) run(`UPDATE _sr_refresh_tokens SET revoked = 1 WHERE family = ?`, [row.family]);
}

export function requestPasswordReset(email: string) {
  const user = get<UserRow>(`SELECT * FROM _sr_users WHERE email = ?`, [email]);
  if (!user) return null;
  const token = randomBytes(32).toString("base64url");
  run(`UPDATE _sr_users SET reset_token = ?, reset_expires = ? WHERE id = ?`, [sha256(token), new Date(Date.now() + 3600_000).toISOString(), user.id]);
  return token;
}

export function resetPassword(token: string, password: string) {
  const user = get<UserRow & { reset_expires: string }>(`SELECT * FROM _sr_users WHERE reset_token = ?`, [sha256(token)]);
  if (!user || user.reset_expires < now()) throw new HttpError(400, "Invalid or expired reset token");
  run(`UPDATE _sr_users SET password_hash = ?, reset_token = NULL, reset_expires = NULL WHERE id = ?`, [hashPassword(password), user.id]);
  run(`UPDATE _sr_refresh_tokens SET revoked = 1 WHERE user_id = ?`, [user.id]);
}

export function upsertOAuthUser(provider: string, providerId: string, email: string) {
  let user = get<UserRow>(`SELECT * FROM _sr_users WHERE provider = ? AND provider_id = ?`, [provider, providerId]);
  if (!user) user = get<UserRow>(`SELECT * FROM _sr_users WHERE email = ?`, [email]);
  if (user) {
    run(`UPDATE _sr_users SET provider = COALESCE(provider, ?), provider_id = COALESCE(provider_id, ?), last_login_at = ? WHERE id = ?`, [provider, providerId, now(), user.id]);
  } else {
    const res = run(`INSERT INTO _sr_users (email, role, provider, provider_id, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)`, [
      email,
      getSetting("auth").defaultRole ?? "authenticated",
      provider,
      providerId,
      now(),
      now(),
    ]);
    user = get<UserRow>(`SELECT * FROM _sr_users WHERE id = ?`, [Number(res.lastInsertRowid)]);
  }
  if (!user || user.disabled) throw new HttpError(401, "User disabled");
  return user;
}

export function seedAdmin() {
  if (get(`SELECT 1 FROM _sr_users WHERE role = 'admin'`)) return;
  if (!config.adminEmail || !config.adminPassword) {
    console.warn("[stingray] no admin user: set ADMIN_EMAIL and ADMIN_PASSWORD and restart");
    return;
  }
  run(`INSERT INTO _sr_users (email, password_hash, role, provider, created_at) VALUES (?, ?, 'admin', 'local', ?)`, [
    config.adminEmail,
    hashPassword(config.adminPassword),
    now(),
  ]);
  console.log(`[stingray] admin user created: ${config.adminEmail}`);
}

/* ----------------------------------------------------------------- API keys */

export function createApiKey(input: { name: string; scopes?: Record<string, string[]>; ipWhitelist?: string[]; expiresAt?: string | null; rateLimit?: object | null }) {
  const secret = `sr_${randomBytes(24).toString("base64url")}`;
  const res = run(
    `INSERT INTO _sr_api_keys (name, prefix, key_hash, scopes, ip_whitelist, rate_limit, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [input.name, secret.slice(0, 10), sha256(secret), input.scopes ?? {}, input.ipWhitelist ?? [], input.rateLimit ?? null, input.expiresAt || null, now()],
  );
  return { id: Number(res.lastInsertRowid), key: secret };
}

function ipMatches(ip: string, rule: string) {
  const clean = ip.replace(/^::ffff:/, "");
  if (rule === clean) return true;
  const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(rule);
  if (!m) return false;
  const toInt = (a: string) => a.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
  const bits = Number(m[2]);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return /^\d+\.\d+\.\d+\.\d+$/.test(clean) && (toInt(clean) & mask) === (toInt(m[1]) & mask);
}

function resolveApiKey(secret: string, ip?: string): ApiKeyInfo {
  const row = get<any>(`SELECT * FROM _sr_api_keys WHERE key_hash = ?`, [sha256(secret)]);
  if (!row || row.revoked) throw new HttpError(401, "Invalid API key");
  if (row.expires_at && row.expires_at < now()) throw new HttpError(401, "API key expired");
  const whitelist: string[] = JSON.parse(row.ip_whitelist || "[]");
  if (whitelist.length && (!ip || !whitelist.some((rule) => ipMatches(ip, rule)))) throw new HttpError(403, "IP not allowed for this API key");
  run(`UPDATE _sr_api_keys SET last_used_at = ? WHERE id = ?`, [now(), row.id]);
  return { id: row.id, name: row.name, scopes: JSON.parse(row.scopes || "{}"), rateLimit: row.rate_limit ? JSON.parse(row.rate_limit) : null };
}

/* ----------------------------------------------------------------- request context */

export function resolveContext(headers: { authorization?: string | null; apiKey?: string | null; queryToken?: string | null }, ip?: string): RequestContext {
  const bearer = headers.authorization?.replace(/^Bearer\s+/i, "").trim() || headers.queryToken || "";
  const keySecret = headers.apiKey || (bearer.startsWith("sr_") ? bearer : "");
  if (keySecret) {
    const apiKey = resolveApiKey(keySecret, ip);
    return { kind: "apiKey", role: `apikey:${apiKey.id}`, apiKey, ip };
  }
  if (bearer) {
    const payload = verifyJwt(bearer);
    const user = get<UserRow>(`SELECT id, email, role, disabled FROM _sr_users WHERE id = ?`, [payload.sub]);
    if (!user || user.disabled) throw new HttpError(401, "User not found or disabled");
    return { kind: "user", role: user.role, user: publicUser(user), ip };
  }
  return { kind: "public", role: "public", ip };
}
