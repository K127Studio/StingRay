import { isIP } from "node:net";

/** "203.0.113.7:51234" and "[2001:db8::1]:443" as some proxies write them, down to the address. */
function clean(entry: string): string | null {
  const s = entry.trim();
  const bare = /^\[(.+)\](?::\d+)?$/.exec(s)?.[1] ?? /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(s)?.[1] ?? s;
  return isIP(bare) ? bare : null;
}

/**
 * The caller's address. X-Forwarded-For is written by whoever sends the request, so it only counts
 * when the server sits behind `trustedHops` proxies (STINGRAY_TRUST_PROXY): each one appends the
 * address it saw, so the entry that many places from the right was written by a trusted proxy, and
 * anything further left is the client's own claim.
 */
export function clientAddress(socket: string | undefined, forwardedFor: string | undefined, trustedHops: number): string | undefined {
  if (!trustedHops || !forwardedFor) return socket;
  const chain = forwardedFor.split(",");
  if (chain.length < trustedHops) return socket;
  return clean(chain[chain.length - trustedHops]) ?? socket;
}
