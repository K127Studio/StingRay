/**
 * The email settings, as data: the settings form is drawn from this and the server reads the same
 * field names.
 *
 * How Stingray SENDS mail (password resets, 2FA codes, test emails): one method out of several, and the sender. Stingray does not read a
 * mailbox. Secrets (passwords, API keys, client secrets, refresh tokens) are stored encrypted, see
 * `store.ts`.
 */

export type EmailField = {
  key: string;
  label: string;
  placeholder?: string;
  hint?: string;
  /** Stored encrypted, never sent back to the browser. */
  secret?: boolean;
  /** An environment variable that stands in while the field is empty. */
  env?: string;
  default?: string;
  /** A list to choose from instead of typing. */
  options?: { value: string; label: string }[];
  optional?: boolean;
};

export type EmailMethodId = "smtp" | "resend" | "google" | "microsoft" | "sendgrid";

export type EmailMethod = {
  id: EmailMethodId;
  label: string;
  /** One line under the select: what it is and what it needs. */
  summary: string;
  fields: EmailField[];
};

const SECURITY_OPTIONS = [
  { value: "ssl", label: "SSL / TLS (usually port 465 or 993)" },
  { value: "starttls", label: "STARTTLS (usually port 587 or 143)" },
  { value: "none", label: "None (no encryption)" },
];

export const EMAIL_METHODS: EmailMethod[] = [
  {
    id: "smtp",
    label: "Custom SMTP",
    summary: "Any mail server that speaks SMTP: your host's, a company relay, Mailgun or Brevo through their SMTP details.",
    fields: [
      { key: "host", label: "SMTP host", placeholder: "smtp.example.com" },
      { key: "port", label: "Port", default: "587", placeholder: "587" },
      { key: "security", label: "Security", default: "starttls", options: SECURITY_OPTIONS },
      { key: "username", label: "Username", placeholder: "no-reply@example.com", optional: true },
      { key: "password", label: "Password", secret: true, env: "SMTP_PASSWORD", optional: true },
    ],
  },
  {
    id: "resend",
    label: "Resend",
    summary: "Resend's API. Needs a verified sending domain; the free plan has a monthly allowance of emails.",
    fields: [
      { key: "apiKey", label: "API key", secret: true, env: "RESEND_API_KEY", placeholder: "re_…" },
    ],
  },
  {
    id: "google",
    label: "Google (OAuth2)",
    summary: "Gmail or Google Workspace through OAuth2, so no account password is stored: a client from the Google Cloud console and a refresh token.",
    fields: [
      { key: "user", label: "Google account", placeholder: "you@yourdomain.com" },
      { key: "clientId", label: "Client ID", placeholder: "…apps.googleusercontent.com" },
      { key: "clientSecret", label: "Client secret", secret: true, env: "GOOGLE_MAIL_CLIENT_SECRET" },
      { key: "refreshToken", label: "Refresh token", secret: true, env: "GOOGLE_MAIL_REFRESH_TOKEN", hint: "Granted once for the mail scope; it does not expire while it is used." },
    ],
  },
  {
    id: "microsoft",
    label: "Microsoft 365 (OAuth2)",
    summary: "Outlook or Microsoft 365 through an Entra ID app (client credentials), sending as one mailbox.",
    fields: [
      { key: "user", label: "Mailbox", placeholder: "no-reply@yourdomain.com" },
      { key: "tenantId", label: "Tenant ID", placeholder: "00000000-0000-0000-0000-000000000000" },
      { key: "clientId", label: "Client ID" },
      { key: "clientSecret", label: "Client secret", secret: true, env: "MICROSOFT_MAIL_CLIENT_SECRET" },
    ],
  },
  {
    id: "sendgrid",
    label: "SendGrid",
    summary: "SendGrid's API. Needs a verified sender or domain; has a small free daily allowance.",
    fields: [
      { key: "apiKey", label: "API key", secret: true, env: "SENDGRID_API_KEY", placeholder: "SG.…" },
    ],
  },
];

/** The sender every method shares. */
export const SENDER_FIELDS: EmailField[] = [
  { key: "fromName", label: "From name", default: "Stingray", placeholder: "Stingray" },
  { key: "fromAddress", label: "From address", placeholder: "no-reply@example.com" },
  { key: "replyTo", label: "Reply-to", placeholder: "support@example.com", optional: true },
];

export const EMAIL_METHOD_IDS = EMAIL_METHODS.map((method) => method.id);

export function getEmailMethod(id: EmailMethodId): EmailMethod {
  return EMAIL_METHODS.find((method) => method.id === id)!;
}

/** The saved settings, secrets as they are stored (encrypted) or `""`. */
export type EmailConfig = {
  /** The whole feature: with it off Stingray sends nothing. */
  enabled: boolean;
  method: EmailMethodId;
  sender: Record<string, string>;
  methods: Record<EmailMethodId, Record<string, string>>;
};

const defaultsOf = (fields: EmailField[]) => Object.fromEntries(fields.map((field) => [field.key, field.default ?? ""]));

export function defaultEmailConfig(): EmailConfig {
  const methods = {} as EmailConfig["methods"];
  for (const method of EMAIL_METHODS) methods[method.id] = defaultsOf(method.fields);
  return {
    enabled: false,
    method: "smtp",
    sender: defaultsOf(SENDER_FIELDS),
    methods,
  };
}
