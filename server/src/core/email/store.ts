import { applyChoices, mergeValues, missingFields, openChoices, publicChoices, storedChoices } from "../fieldsettings.js";
import type { SecretInput, SecretState } from "../secret.js";
import { getSetting, setSetting } from "../system.js";
import { HttpError } from "../types.js";
import { EMAIL_METHODS, EMAIL_METHOD_IDS, SENDER_FIELDS, type EmailConfig, type EmailMethodId } from "./registry.js";

/** The email settings in _sr_settings ("email"), secrets encrypted. */

const KEY = "email";

/** Whatever is stored over the defaults. Secrets still encrypted. */
export function loadStoredEmailConfig(): EmailConfig {
  const stored = getSetting<Partial<EmailConfig> | undefined>(KEY);
  return {
    enabled: stored?.enabled === true,
    method: stored?.method && EMAIL_METHOD_IDS.includes(stored.method) ? stored.method : "smtp",
    sender: mergeValues(SENDER_FIELDS, stored?.sender),
    methods: storedChoices(EMAIL_METHODS, stored?.methods),
  };
}

/** Ready to use, secrets in plain text (an empty one falls back to its env variable). Server only. */
export function loadEmailConfig(): EmailConfig {
  const config = loadStoredEmailConfig();
  return { ...config, methods: openChoices(EMAIL_METHODS, config.methods) };
}

export type PublicEmailConfig = EmailConfig & {
  secrets: Record<EmailMethodId, Record<string, SecretState>>;
  /** Why mail cannot be sent right now ([] when it can). */
  problems: string[];
};

/** `methods` without the secrets: of those only whether each one is stored. */
export function loadPublicEmailConfig(): PublicEmailConfig {
  const stored = loadStoredEmailConfig();
  const { values: methods, secrets } = publicChoices(EMAIL_METHODS, stored.methods);
  return { ...stored, methods, secrets, problems: emailSendingProblems() };
}

export interface EmailSettingsInput {
  enabled: boolean;
  method: EmailMethodId;
  sender: Record<string, string>;
  methods: Partial<Record<EmailMethodId, Record<string, string>>>;
  secrets: Partial<Record<EmailMethodId, Record<string, SecretInput>>>;
}

const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

/** Changes what is given and leaves the rest as it is: { enabled: false } is only the switch. */
export async function saveEmailConfig(input: Partial<EmailSettingsInput>) {
  if (input.method !== undefined && !EMAIL_METHOD_IDS.includes(input.method)) throw new HttpError(400, "Unknown email method");
  const current = loadStoredEmailConfig();
  const sender = mergeValues(SENDER_FIELDS, current.sender, input.sender);
  for (const f of ["fromAddress", "replyTo"]) if (sender[f] && !EMAIL_RE.test(sender[f])) throw new HttpError(400, `Sender: ${f} is not an email address`);
  await setSetting(KEY, {
    enabled: input.enabled === undefined ? current.enabled : input.enabled === true,
    method: input.method ?? current.method,
    sender,
    methods: applyChoices(EMAIL_METHODS, current.methods, input.methods, input.secrets),
  } satisfies EmailConfig);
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
  const problems: string[] = [];
  const m = missingFields(method.fields, config.methods[method.id]);
  if (m.length) problems.push(`${method.label}: missing ${m.join(", ")}.`);
  const s = missingFields(SENDER_FIELDS, config.sender);
  if (s.length) problems.push(`Sender: missing ${s.join(", ")}.`);
  return problems;
}

export const canSendEmail = () => emailSendingProblems().length === 0;
