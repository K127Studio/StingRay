import { AsyncLocalStorage } from "node:async_hooks";

/** Who made the HTTP request that is being handled, and from where. For apps with the "request" permission. */
export interface RequestInfo {
  id: string;
  /** When the request arrived. */
  at: string;
  method: string;
  /** Without the query string, which may hold tokens. */
  path: string;
  host: string | null;
  ip: string | null;
  /** Two-letter country, when Cloudflare is a trusted proxy in front of the server. */
  country: string | null;
  userAgent: string | null;
  language: string | null;
  origin: string | null;
  referer: string | null;
  /** The other headers, without the ones that carry credentials. */
  headers: Record<string, string>;
  user: { kind: "user" | "apiKey" | "public" | "system"; id: number | null; email: string | null; role: string; apiKey: string | null };
}

export const requestStore = new AsyncLocalStorage<RequestInfo | null>();
/** null outside a request: timers, scheduled publishing. */
export const currentRequest = () => requestStore.getStore() ?? null;

/** The app that is running, so what it writes can be told from what a person writes. */
export const appStore = new AsyncLocalStorage<string>();

/** What apps add to the answer of the request being handled, by app id. */
export const replyStore = new AsyncLocalStorage<Record<string, Record<string, unknown>>>();
export function addToReply(appId: string, data: Record<string, unknown>) {
  const reply = replyStore.getStore();
  if (reply) reply[appId] = { ...reply[appId], ...data };
}
/** { apps } to spread in the answer, or nothing. */
export function appsReply() {
  const reply = replyStore.getStore();
  return reply && Object.keys(reply).length ? { apps: reply } : {};
}

const PRIVATE = /auth|cookie|token|secret|key|session|signature|password|csrf|jwt/i;
export const safeHeaders = (headers: Record<string, string>) => Object.fromEntries(Object.entries(headers).filter(([name]) => !PRIVATE.test(name)));
