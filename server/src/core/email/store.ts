import { getSetting, setSetting } from "../system.js";
import { applySecret, resolveSecret, secretState, type SecretInput, type SecretState } from "../secret.js";
import { HttpError } from "../types.js";
import { EMAIL_METHODS, EMAIL_METHOD_IDS, SENDER_FIELDS, defaultEmailConfig, type EmailConfig, type EmailField, type EmailMethodId } from "./registry.js";

/** The email settings in _sr_settings ("email"), secrets encrypted. Ported from the Hanuman settings store. */

const KEY = "email";

function mergeFields(target: Record<string, string>, source: unknown, fields: EmailField[]) {
  if (!source || typeof source !== "object") return;
  for (const field of fields) {
    const value = (source as Record<string, unknown>)[field.key];
    if (typeof value === "string") target[field.key] = value;
  }
}

/** Whatever is stored over the defaults, so a field added later has a value. Secrets still encrypted. */
export function loadStoredEmailConfig(): EmailConfig {
  const config = defaultEmailConfig();
  const stored = getSetting<Partial<EmailConfig> | undefined>(KEY);
  if (!stored || typeof stored !== "object") return config;
  if (typeof stored.enabled === "boolean") config.enabled = stored.enabled;
  if (stored.method && EMAIL_METHOD_IDS.includes(stored.method)) config.method = stored.method;
  mergeFields(config.sender, stored.sender, SENDER_FIELDS);
  for (const method of EMAIL_METHODS) mergeFields(config.methods[method.id], stored.methods?.[method.id], method.fields);
  return config;
}

/** Ready to use, secrets in plain text (an empty one falls back to its env variable). Server only. */
export function loadEmailConfig(): EmailConfig {
  const config: EmailConfig = structuredClone(loadStoredEmailConfig());
  for (const method of EMAIL_METHODS) {
    const values = config.methods[method.id];
    for (const field of method.fields) if (field.secret) values[field.key] = resolveSecret(values[field.key], field.env);
  }
  return config;
}

export type PublicEmailConfig = Omit<EmailConfig, "methods"> & {
  /** Plain fields only; secrets are left out. */
  methods: Record<EmailMethodId, Record<string, string>>;
  secrets: Record<EmailMethodId, Record<string, SecretState>>;
  /** Why mail cannot be sent right now ([] when it can). */
  problems: string[];
};

export function loadPublicEmailConfig(): PublicEmailConfig {
  const stored = loadStoredEmailConfig();
  const methods = {} as PublicEmailConfig["methods"];
  const secrets = {} as PublicEmailConfig["secrets"];
  for (const method of EMAIL_METHODS) {
    methods[method.id] = {};
    secrets[method.id] = {};
    for (const field of method.fields) {
      const value = stored.methods[method.id][field.key];
      if (field.secret) secrets[method.id][field.key] = secretState(value, field.env);
      else methods[method.id][field.key] = value;
    }
  }
  return { enabled: stored.enabled, method: stored.method, sender: stored.sender, methods, secrets, problems: emailSendingProblems() };
}

export interface EmailSettingsInput {
  enabled: boolean;
  method: EmailMethodId;
  sender: Record<string, string>;
  methods: Partial<Record<EmailMethodId, Record<string, string>>>;
  secrets?: Partial<Record<EmailMethodId, Record<string, SecretInput>>>;
}

const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

export function saveEmailConfig(input: EmailSettingsInput) {
  if (!EMAIL_METHOD_IDS.includes(input.method)) throw new HttpError(400, "Unknown email method");
  const current = loadStoredEmailConfig();
  const next = defaultEmailConfig();
  next.enabled = input.enabled === true;
  next.method = input.method;
  for (const f of SENDER_FIELDS) next.sender[f.key] = String(input.sender?.[f.key] ?? f.default ?? "").trim();
  for (const f of ["fromAddress", "replyTo"]) if (next.sender[f] && !EMAIL_RE.test(next.sender[f])) throw new HttpError(400, `Sender: ${f} is not an email address`);
  for (const method of EMAIL_METHODS) {
    for (const field of method.fields) {
      next.methods[method.id][field.key] = field.secret
        ? applySecret(current.methods[method.id][field.key], input.secrets?.[method.id]?.[field.key])
        : String(input.methods?.[method.id]?.[field.key] ?? field.default ?? "").trim();
    }
  }
  setSetting(KEY, next);
  return loadPublicEmailConfig();
}

/** Why Stingray cannot send mail right now, one line each, or [] when it can. Never throws. */
export function emailSendingProblems(): string[] {
  let config: EmailConfig;
  try {
    config = loadEmailConfig();
  } catch {
    return ["The email settings could not be read."];
  }
  if (!config.enabled) return ["Email sending is switched off."];
  const method = EMAIL_METHODS.find((m) => m.id === config.method);
  if (!method) return ["No sending method is chosen."];
  const missing = (values: Record<string, string>, fields: EmailField[]) =>
    fields.filter((f) => !f.optional && !String(values[f.key] ?? "").trim()).map((f) => f.label);
  const problems: string[] = [];
  const m = missing(config.methods[method.id] ?? {}, method.fields);
  if (m.length) problems.push(`${method.label}: missing ${m.join(", ")}.`);
  const s = missing(config.sender ?? {}, SENDER_FIELDS);
  if (s.length) problems.push(`Sender: missing ${s.join(", ")}.`);
  return problems;
}

export const canSendEmail = () => emailSendingProblems().length === 0;
