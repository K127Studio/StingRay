import { audit } from "./audit.js";
import { currentRequest } from "./requestinfo.js";
import { applySecret, resolveSecret, secretState, type SecretInput, type SecretState } from "./secret.js";
import { getSetting, setSetting } from "./system.js";
import { HttpError } from "./types.js";

/**
 * Settings → Security, stored in _sr_settings ("security"):
 *   twoFactor  who must use two-factor auth and with which methods (authenticator app, email code)
 *   logs       the activity log: on/off and where it is written (local folder, S3 or R2, like media)
 * The log storage secret key is kept encrypted (secret.ts) and never sent back to the browser.
 */

export type TwoFactorPolicy = "off" | "optional" | "admins" | "everyone";
export type LogDriver = "local" | "s3" | "r2";

export interface LogStorage {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  /** Encrypted when stored. */
  secretAccessKey: string;
  /** Folder inside the bucket, e.g. "stingray/logs". */
  prefix: string;
}

export interface SecuritySettings {
  twoFactor: { policy: TwoFactorPolicy; methods: { totp: boolean; email: boolean }; issuer: string };
  logs: { enabled: boolean; driver: LogDriver; includeContent: boolean; storage: LogStorage };
}

export const DEFAULT_SECURITY: SecuritySettings = {
  twoFactor: { policy: "optional", methods: { totp: true, email: true }, issuer: "Stingray" },
  logs: { enabled: false, driver: "local", includeContent: false, storage: { endpoint: "", region: "auto", bucket: "", accessKeyId: "", secretAccessKey: "", prefix: "logs" } },
};

const POLICIES: TwoFactorPolicy[] = ["off", "optional", "admins", "everyone"];
const DRIVERS: LogDriver[] = ["local", "s3", "r2"];

export function loadSecurity(): SecuritySettings {
  const s = getSetting<Partial<SecuritySettings> | undefined>("security") ?? {};
  return {
    twoFactor: { ...DEFAULT_SECURITY.twoFactor, ...s.twoFactor, methods: { ...DEFAULT_SECURITY.twoFactor.methods, ...s.twoFactor?.methods } },
    logs: { ...DEFAULT_SECURITY.logs, ...s.logs, storage: { ...DEFAULT_SECURITY.logs.storage, ...s.logs?.storage } },
  };
}

export type PublicSecurity = Omit<SecuritySettings, "logs"> & {
  logs: Omit<SecuritySettings["logs"], "storage"> & { storage: Omit<LogStorage, "secretAccessKey">; secretAccessKey: SecretState };
};

export function publicSecurity(): PublicSecurity {
  const s = loadSecurity();
  const { secretAccessKey, ...storage } = s.logs.storage;
  return { twoFactor: s.twoFactor, logs: { ...s.logs, storage, secretAccessKey: secretState(secretAccessKey, "LOGS_S3_SECRET_ACCESS_KEY") } };
}

/** The log storage with its secret in plain text, for the writer only. */
export function logStorageConfig() {
  const s = loadSecurity().logs;
  return { ...s, storage: { ...s.storage, secretAccessKey: resolveSecret(s.storage.secretAccessKey, "LOGS_S3_SECRET_ACCESS_KEY") } };
}

export interface SecurityInput {
  twoFactor: SecuritySettings["twoFactor"];
  logs: Omit<SecuritySettings["logs"], "storage"> & { storage: Omit<LogStorage, "secretAccessKey"> };
  secretAccessKey?: SecretInput;
}

export async function saveSecurity(input: SecurityInput) {
  const current = loadSecurity();
  const tf = input.twoFactor ?? current.twoFactor;
  if (!POLICIES.includes(tf.policy)) throw new HttpError(400, "Unknown two-factor policy");
  const methods = { totp: tf.methods?.totp !== false, email: tf.methods?.email === true };
  if (tf.policy !== "off" && !methods.totp && !methods.email) throw new HttpError(400, "Choose at least one two-factor method");
  const logs = input.logs ?? current.logs;
  if (!DRIVERS.includes(logs.driver)) throw new HttpError(400, "Unknown log storage driver");
  const storage: LogStorage = {
    endpoint: String(logs.storage?.endpoint ?? "").trim().replace(/\/$/, ""),
    region: String(logs.storage?.region ?? "auto").trim() || "auto",
    bucket: String(logs.storage?.bucket ?? "").trim(),
    accessKeyId: String(logs.storage?.accessKeyId ?? "").trim(),
    prefix: String(logs.storage?.prefix ?? "logs").trim().replace(/^\/+|\/+$/g, ""),
    secretAccessKey: applySecret(current.logs.storage.secretAccessKey, input.secretAccessKey),
  };
  if (logs.driver !== "local" && storage.endpoint && !/^https?:\/\//.test(storage.endpoint)) throw new HttpError(400, "Log storage endpoint must start with https://");
  const next: SecuritySettings = {
    twoFactor: { policy: tf.policy, methods, issuer: String(tf.issuer ?? "Stingray").trim() || "Stingray" },
    logs: { enabled: logs.enabled === true, driver: logs.driver, includeContent: logs.includeContent === true, storage },
  };
  await store(current, next);
  return publicSecurity();
}

/** Only the on/off of the activity log: where it is written stays as it is. */
export async function setLogEnabled(enabled: boolean) {
  const current = loadSecurity();
  await store(current, { ...current, logs: { ...current.logs, enabled: enabled === true } });
}

async function store(current: SecuritySettings, next: SecuritySettings) {
  if (current.logs.enabled && !next.logs.enabled) {
    const who = currentRequest();
    audit("ACTIVITY_LOG_OFF", {}, { actor: who?.user.email ? who.user : null, ip: who?.ip, userAgent: who?.userAgent });
  }
  await setSetting("security", next);
}
