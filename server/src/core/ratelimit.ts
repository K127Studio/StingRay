import { getRole } from "./permissions.js";
import { getSetting } from "./system.js";
import type { RequestContext } from "./types.js";

interface Window {
  count: number;
  resetAt: number;
}

const windows = new Map<string, Window>();
setInterval(() => {
  const t = Date.now();
  for (const [k, w] of windows) if (w.resetAt < t) windows.delete(k);
}, 60_000).unref();

export interface LimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
}

/**
 * Fixed-window limiter. The most specific rule wins: API key, then endpoint, then role, then
 * the default. Admins are never limited.
 */
export function checkRateLimit(ctx: RequestContext, method: string, path: string): LimitResult | null {
  const settings = getSetting("rateLimit");
  if (!settings?.enabled || ctx.role === "admin" || ctx.kind === "system") return null;
  const endpointKey = `${method} ${path}`;
  const endpointRule = settings.endpoints?.[endpointKey] ?? settings.endpoints?.[`* ${path}`];
  const rule = ctx.apiKey?.rateLimit ?? endpointRule ?? getRole(ctx.role)?.rate_limit ?? settings.default;
  if (!rule?.max) return null;
  const who = ctx.apiKey ? `key:${ctx.apiKey.id}` : ctx.user ? `user:${ctx.user.id}` : `ip:${ctx.ip ?? "?"}`;
  const bucket = `${who}|${endpointRule ? endpointKey : "*"}`;
  const t = Date.now();
  let w = windows.get(bucket);
  if (!w || w.resetAt < t) {
    w = { count: 0, resetAt: t + (rule.windowMs ?? 60_000) };
    windows.set(bucket, w);
  }
  w.count++;
  return { allowed: w.count <= rule.max, limit: rule.max, remaining: Math.max(rule.max - w.count, 0), resetAt: w.resetAt };
}
