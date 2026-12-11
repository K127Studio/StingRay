/**
 * Sends one email with the method chosen in Settings → Email. Ported from Hanuman.
 *
 * Resend, SendGrid, Google and Microsoft go through their HTTP APIs with `fetch`, so they work on
 * any runtime. Custom SMTP needs a TCP connection: nodemailer, loaded only when SMTP is chosen.
 * Throws with a readable message when the mail cannot be sent; callers show it to the admin (never the secrets).
 */

import { loadEmailConfig } from "./store.js";
import type { EmailConfig } from "./registry.js";

/** A picture the HTML shows with `<img src="cid:…">`, sent inside the email itself. */
export type InlineImage = { cid: string; filename: string; contentType: string; base64: string };
/** `body` is the plain-text version, always sent; `html` (with its `inline` pictures) is optional. */
type Message = {
  to: string;
  subject: string;
  body: string;
  html?: string;
  inline?: InlineImage[];
  /** Replaces the settings' reply-to for this email, e.g. the visitor who wrote a contact message. */
  replyTo?: string;
};
type Sender = { fromName: string; fromAddress: string; replyTo: string };

const formatAddress = (name: string, address: string) => (name ? `"${name.replace(/"/g, "'")}" <${address}>` : address);

/** Reads a failed API response as one line: the provider's own message when it gives one. */
async function failure(provider: string, response: Response): Promise<Error> {
  let detail = "";
  try {
    detail = (await response.text()).slice(0, 500);
  } catch {
    // The status alone has to do.
  }
  return new Error(`${provider} refused the email (HTTP ${response.status})${detail ? `: ${detail}` : "."}`);
}

async function sendWithResend(values: Record<string, string>, sender: Sender, message: Message) {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${values.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: formatAddress(sender.fromName, sender.fromAddress),
      to: [message.to],
      subject: message.subject,
      text: message.body,
      ...(message.html ? { html: message.html } : {}),
      ...(message.html && message.inline?.length
        ? { attachments: message.inline.map((image) => ({ filename: image.filename, content: image.base64, content_type: image.contentType, content_id: image.cid })) }
        : {}),
      ...(sender.replyTo ? { reply_to: sender.replyTo } : {}),
    }),
  });
  if (!response.ok) throw await failure("Resend", response);
}

async function sendWithSendGrid(values: Record<string, string>, sender: Sender, message: Message) {
  const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${values.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: message.to }] }],
      from: { email: sender.fromAddress, ...(sender.fromName ? { name: sender.fromName } : {}) },
      ...(sender.replyTo ? { reply_to: { email: sender.replyTo } } : {}),
      subject: message.subject,
      content: [
        { type: "text/plain", value: message.body },
        ...(message.html ? [{ type: "text/html", value: message.html }] : []),
      ],
      ...(message.html && message.inline?.length
        ? { attachments: message.inline.map((image) => ({ content: image.base64, type: image.contentType, filename: image.filename, disposition: "inline", content_id: image.cid })) }
        : {}),
    }),
  });
  if (!response.ok) throw await failure("SendGrid", response);
}

const wrap76 = (base64: string) => base64.replace(/(.{76})/g, "$1\r\n");
const base64Part = (contentType: string, text: string) => [
  `Content-Type: ${contentType}; charset="UTF-8"`,
  "Content-Transfer-Encoding: base64",
  "",
  wrap76(Buffer.from(text, "utf8").toString("base64")),
];

/**
 * An RFC 822 message, as the Gmail API wants it (base64url in `raw`): plain text alone, or
 * multipart/related { multipart/alternative { text, html }, inline pictures } when there is HTML.
 */
function rawMessage(sender: Sender, message: Message): string {
  const encodeHeader = (value: string) => `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
  const from = sender.fromName ? `${encodeHeader(sender.fromName)} <${sender.fromAddress}>` : sender.fromAddress;
  const headers = [
    `From: ${from}`,
    `To: ${message.to}`,
    ...(sender.replyTo ? [`Reply-To: ${sender.replyTo}`] : []),
    `Subject: ${encodeHeader(message.subject)}`,
    "MIME-Version: 1.0",
  ];

  let lines: string[];
  if (!message.html) {
    lines = [...headers, ...base64Part("text/plain", message.body)];
  } else {
    const stamp = Date.now().toString(36);
    const related = `rel_${stamp}`;
    const alternative = `alt_${stamp}`;
    lines = [
      ...headers,
      `Content-Type: multipart/related; boundary="${related}"`,
      "",
      `--${related}`,
      `Content-Type: multipart/alternative; boundary="${alternative}"`,
      "",
      `--${alternative}`,
      ...base64Part("text/plain", message.body),
      `--${alternative}`,
      ...base64Part("text/html", message.html),
      `--${alternative}--`,
      ...(message.inline ?? []).flatMap((image) => [
        `--${related}`,
        `Content-Type: ${image.contentType}; name="${image.filename}"`,
        "Content-Transfer-Encoding: base64",
        `Content-ID: <${image.cid}>`,
        `Content-Disposition: inline; filename="${image.filename}"`,
        "",
        wrap76(image.base64),
      ]),
      `--${related}--`,
    ];
  }
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

async function sendWithGoogle(values: Record<string, string>, sender: Sender, message: Message) {
  const token = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: values.clientId,
      client_secret: values.clientSecret,
      refresh_token: values.refreshToken,
      grant_type: "refresh_token",
    }),
  });
  if (!token.ok) throw await failure("Google sign-in", token);
  const { access_token } = (await token.json()) as { access_token: string };

  const response = await fetch(`https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(values.user || "me")}/messages/send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ raw: rawMessage(sender, message) }),
  });
  if (!response.ok) throw await failure("Gmail", response);
}

async function sendWithMicrosoft(values: Record<string, string>, sender: Sender, message: Message) {
  const token = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(values.tenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: values.clientId,
      client_secret: values.clientSecret,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
    }),
  });
  if (!token.ok) throw await failure("Microsoft sign-in", token);
  const { access_token } = (await token.json()) as { access_token: string };

  // Sent as the configured mailbox; the from address is used when the mailbox may send as it.
  const response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(values.user)}/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        subject: message.subject,
        body: message.html ? { contentType: "HTML", content: message.html } : { contentType: "Text", content: message.body },
        ...(message.html && message.inline?.length
          ? {
              attachments: message.inline.map((image) => ({
                "@odata.type": "#microsoft.graph.fileAttachment",
                name: image.filename,
                contentType: image.contentType,
                contentBytes: image.base64,
                contentId: image.cid,
                isInline: true,
              })),
            }
          : {}),
        toRecipients: [{ emailAddress: { address: message.to } }],
        from: { emailAddress: { address: sender.fromAddress, ...(sender.fromName ? { name: sender.fromName } : {}) } },
        ...(sender.replyTo ? { replyTo: [{ emailAddress: { address: sender.replyTo } }] } : {}),
      },
      saveToSentItems: false,
    }),
  });
  if (!response.ok) throw await failure("Microsoft Graph", response);
}

async function sendWithSmtp(values: Record<string, string>, sender: Sender, message: Message) {
  const { createTransport } = await import("nodemailer");
  const port = Number(values.port) || 587;
  const transport = createTransport({
    host: values.host,
    port,
    secure: values.security === "ssl",
    requireTLS: values.security === "starttls",
    ignoreTLS: values.security === "none",
    auth: values.username ? { user: values.username, pass: values.password } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  try {
    await transport.sendMail({
      from: { name: sender.fromName, address: sender.fromAddress },
      to: message.to,
      replyTo: sender.replyTo || undefined,
      subject: message.subject,
      text: message.body,
      ...(message.html
        ? {
            html: message.html,
            attachments: (message.inline ?? []).map((image) => ({
              filename: image.filename,
              content: Buffer.from(image.base64, "base64"),
              contentType: image.contentType,
              cid: image.cid,
            })),
          }
        : {}),
    });
  } catch (error) {
    throw new Error(`The SMTP server refused the email: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    transport.close();
  }
}

const SENDERS: Record<EmailConfig["method"], (values: Record<string, string>, sender: Sender, message: Message) => Promise<void>> = {
  smtp: sendWithSmtp,
  resend: sendWithResend,
  sendgrid: sendWithSendGrid,
  google: sendWithGoogle,
  microsoft: sendWithMicrosoft,
};

export async function sendEmail({ to, subject, body, html, inline, replyTo }: Message) {
  const config = loadEmailConfig();
  if (!config.enabled) throw new Error("Email sending is switched off.");
  const send = SENDERS[config.method];
  if (!send) throw new Error("No sending method is chosen.");

  const sender: Sender = {
    fromName: config.sender.fromName?.trim() ?? "",
    fromAddress: config.sender.fromAddress?.trim() ?? "",
    // A per-email reply-to must be a plain address: it goes into a header as is.
    replyTo: (replyTo && /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(replyTo) ? replyTo : config.sender.replyTo?.trim()) ?? "",
  };
  if (!sender.fromAddress) throw new Error("The from address is missing in the email settings.");

  await send(config.methods[config.method] ?? {}, sender, { to, subject, body, html, inline });
  return { success: true };
}
