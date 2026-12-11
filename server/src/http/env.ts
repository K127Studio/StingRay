import type { Context, MiddlewareHandler } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { resolveContext } from "../core/auth.js";
import { isAdmin } from "../core/permissions.js";
import { checkRateLimit } from "../core/ratelimit.js";
import { HttpError, type RequestContext } from "../core/types.js";

export type AppEnv = { Variables: { ctx: RequestContext } };

export function clientIp(c: Context) {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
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
  await next();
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
    ip: c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || clientIp(c) || null,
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
