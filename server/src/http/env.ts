import type { Context, MiddlewareHandler } from "hono";
import { randomUUID } from "node:crypto";
import { getConnInfo } from "@hono/node-server/conninfo";
import { config } from "../config.js";
import { clientAddress } from "./ip.js";
import { resolveContext } from "../core/auth.js";
import { isAdmin } from "../core/permissions.js";
import { replyStore, requestStore, safeHeaders, type RequestInfo } from "../core/requestinfo.js";
import { checkRateLimit } from "../core/ratelimit.js";
import { HttpError, type RequestContext } from "../core/types.js";

export type AppEnv = { Variables: { ctx: RequestContext } };

let warnedProxy = false;

/** The caller's address, for rate limits, sign-in limits, API key allowlists and the activity log. */
export function clientIp(c: Context) {
  let socket: string | undefined;
  try {
    socket = getConnInfo(c).remote.address;
  } catch {
    /* no socket (in-process request) */
  }
  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded && !config.trustProxy && !warnedProxy) {
    warnedProxy = true;
    console.warn("[stingray] requests carry X-Forwarded-For but STINGRAY_TRUST_PROXY is not set: behind a proxy every visitor shares one address, and its limits. Set it to the number of proxies.");
  }
  return clientAddress(socket, forwarded, config.trustProxy);
}

function requestInfo(c: Context, ctx: RequestContext): RequestInfo {
  const header = (name: string) => c.req.header(name) ?? null;
  // Without the query string of the page it came from: it may hold tokens.
  const referer = header("referer");
  return {
    id: randomUUID(),
    at: new Date().toISOString(),
    method: c.req.method,
    path: c.req.path,
    host: header("host"),
    ip: ctx.ip ?? null,
    country: config.trustProxy ? header("cf-ipcountry") : null,
    userAgent: header("user-agent"),
    language: header("accept-language"),
    origin: header("origin"),
    referer: referer && referer.split(/[?#]/)[0],
    headers: { ...safeHeaders(c.req.header() as Record<string, string>), ...(referer ? { referer: referer.split(/[?#]/)[0] } : {}) },
    user: { kind: ctx.kind, id: ctx.user?.id ?? null, email: ctx.user?.email ?? null, role: ctx.role, apiKey: ctx.apiKey?.name ?? null },
  };
}

/** Resolves who is calling (JWT, API key or public) once per request. */
export const withContext: MiddlewareHandler<AppEnv> = async (c, next) => {
  const ctx = resolveContext(
    {
      authorization: c.req.header("authorization"),
      apiKey: c.req.header("x-api-key"),
      queryToken: c.req.path === "/realtime" ? c.req.query("access_token") : null,
    },
    clientIp(c),
  );
  const locale = c.req.header("x-locale");
  if (locale) ctx.locale = locale;
  c.set("ctx", ctx);
  await requestStore.run(requestInfo(c, ctx), () => replyStore.run({}, next));
};

export const rateLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  // Collapse ids so /api/posts/1 and /api/posts/2 share the same endpoint rule.
  const path = c.req.path.replace(/\/\d+(?=\/|$)/g, "/:id");
  const result = checkRateLimit(c.get("ctx"), c.req.method, path);
  if (result) {
    c.header("X-RateLimit-Limit", String(result.limit));
    c.header("X-RateLimit-Remaining", String(result.remaining));
    c.header("X-RateLimit-Reset", String(Math.ceil(result.resetAt / 1000)));
    if (!result.allowed) {
      c.header("Retry-After", String(Math.ceil((result.resetAt - Date.now()) / 1000)));
      throw new HttpError(429, "Too many requests");
    }
  }
  await next();
};

export const adminOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  const ctx = c.get("ctx");
  if (!isAdmin(ctx)) throw new HttpError(ctx.kind === "public" ? 401 : 403, "Admin access required");
  await next();
};

/** Who and from where, for the activity log. */
export function auditMeta(c: Context<AppEnv>, actor?: { id?: number | null; email?: string | null; role?: string | null } | null) {
  const ctx = c.get("ctx");
  return {
    actor: actor !== undefined ? actor : ctx?.user ? { id: ctx.user.id, email: ctx.user.email, role: ctx.user.role } : ctx?.apiKey ? { email: `api-key:${ctx.apiKey.name}`, id: ctx.apiKey.id, role: ctx.role } : null,
    ip: clientIp(c) ?? null,
    userAgent: c.req.header("user-agent") ?? null,
  };
}

export async function body<T = any>(c: Context): Promise<T> {
  const text = await c.req.text();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, "Body must be valid JSON");
  }
}
