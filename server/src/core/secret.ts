import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { config } from "../config.js";

/**
 * Encryption for secrets kept in _sr_settings and _sr_users (API keys, SMTP passwords, TOTP secrets),
 * so a copy of the database file does not hand them over.
 *
 * AES-256-GCM; the key is SETTINGS_ENCRYPTION_KEY when set, otherwise derived from JWT_SECRET.
 * Changing that secret makes stored values unreadable: they then have to be entered again.
 * A stored value reads `enc:v1:<iv>:<tag>:<data>`, each part base64url.
 */

const PREFIX = "enc:v1:";

function key(): Buffer {
  const secret = process.env.SETTINGS_ENCRYPTION_KEY || config.jwtSecret;
  return Buffer.from(hkdfSync("sha256", secret, "stingray-settings", "secret-v1", 32));
}

export const isEncrypted = (value: unknown): value is string => typeof value === "string" && value.startsWith(PREFIX);

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return PREFIX + [iv, cipher.getAuthTag(), data].map((p) => p.toString("base64url")).join(":");
}

/** The plain text, or null when the value cannot be read with the current key. */
export function decryptSecret(stored: string | null | undefined): string | null {
  if (!isEncrypted(stored)) return null;
  try {
    const [iv, tag, data] = stored.slice(PREFIX.length).split(":").map((p) => Buffer.from(p, "base64url"));
    const decipher = createDecipheriv("aes-256-gcm", key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** What the browser posts for a secret field: keep the stored one, replace it, or remove it. */
export type SecretInput = { action: "keep" } | { action: "replace"; value: string } | { action: "clear" };
/** What the browser is told about a secret: never the value. */
export interface SecretState {
  stored: boolean;
  unreadable: boolean;
  fromEnv: boolean;
}

export function secretState(stored: string | undefined, env?: string): SecretState {
  return {
    stored: !!stored,
    unreadable: !!stored && decryptSecret(stored) === null,
    fromEnv: !stored && !!env && !!process.env[env],
  };
}

/** Applies a SecretInput to the stored (encrypted) value. */
export function applySecret(current: string | undefined, input: SecretInput | undefined): string {
  const s = input ?? { action: "keep" };
  if (s.action === "replace" && s.value.trim()) return encryptSecret(s.value.trim());
  if (s.action === "clear") return "";
  return isEncrypted(current) ? current : "";
}

/** Plain value of a stored secret, falling back to an environment variable when empty. */
export const resolveSecret = (stored: string | undefined, env?: string) => (stored ? decryptSecret(stored) : null) ?? (env ? process.env[env] ?? "" : "");
