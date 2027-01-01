import { HttpError } from "./types.js";

/**
 * Limits for guessing attacks on the auth endpoints, separate from the general API rate limit
 * (300 requests a minute is far too many password guesses). Counters live in memory, per key,
 * in a fixed window; a key over its limit gets 429 until the window ends.
 */

interface Window {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Window>();

export interface Rule {
  max: number;
  windowMs: number;
}

export const RULES = {
  /** Wrong passwords for one account from one address. */
  loginPerAccount: { max: 5, windowMs: 15 * 60_000 },
  /** Wrong passwords from one address, any account (password spraying). */
  loginPerIp: { max: 30, windowMs: 15 * 60_000 },
  /** Reset emails for one account, and requests from one address. */
  resetPerAccount: { max: 3, windowMs: 60 * 60_000 },
  resetPerIp: { max: 10, windowMs: 60 * 60_000 },
  /** Reset and invitation tokens tried from one address. */
  tokenPerIp: { max: 20, windowMs: 15 * 60_000 },
  /** Wrong passwords for one record through POST /api/:model/verify. */
  verifyPerRecord: { max: 10, windowMs: 15 * 60_000 },
} satisfies Record<string, Rule>;

function bucket(key: string, rule: Rule) {
  const now = Date.now();
  let w = buckets.get(key);
  if (!w || w.resetAt <= now) {
    // Keys come from what callers send: do not keep the finished ones forever.
    if (buckets.size > 10_000) for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
    w = { count: 0, resetAt: now + rule.windowMs };
    buckets.set(key, w);
  }
  return w;
}

/** Throws 429 if any of the keys is already over its limit. */
export function assertAllowed(...checks: [string, Rule][]) {
  for (const [key, rule] of checks) {
    const w = bucket(key, rule);
    if (w.count >= rule.max) {
      const minutes = Math.max(1, Math.ceil((w.resetAt - Date.now()) / 60_000));
      throw new HttpError(429, `Too many attempts: try again in ${minutes} minute${minutes === 1 ? "" : "s"}`);
    }
  }
}

/** Counts one attempt (a failure, or any request for endpoints limited per call). */
export function hit(...checks: [string, Rule][]) {
  for (const [key, rule] of checks) bucket(key, rule).count++;
}

/** Takes back a hit counted before knowing the answer, when it was a good one. */
export function unhit(...checks: [string, Rule][]) {
  for (const [key, rule] of checks) {
    const w = bucket(key, rule);
    w.count = Math.max(0, w.count - 1);
  }
}

export function clear(key: string) {
  buckets.delete(key);
}

// Drop finished windows now and then, so the map does not grow without end.
setInterval(() => {
  const now = Date.now();
  for (const [k, w] of buckets) if (w.resetAt <= now) buckets.delete(k);
}, 10 * 60_000).unref();
