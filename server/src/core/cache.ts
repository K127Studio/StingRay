import { createHash } from "node:crypto";
import { get } from "./db.js";
import { affectedTables } from "./dependencies.js";

/** Recursively sorts object keys so that `{a:1,b:2}` and `{b:2,a:1}` hash the same. */
export function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value as object)
    .filter((k) => (value as any)[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as any)[k])}`).join(",")}}`;
}

export const hashPayload = (value: unknown) => createHash("sha256").update(stableStringify(value)).digest("hex");

/** A store the cache can sit on: memory now, Redis by implementing the same four methods. */
export interface CacheStore {
  get(key: string): unknown | undefined;
  set(key: string, value: unknown, ttlSeconds: number, tags: string[]): void;
  invalidateTags(tags: string[]): number;
  clear(): void;
  size(): number;
}

class MemoryStore implements CacheStore {
  private entries = new Map<string, { value: unknown; expires: number; tags: string[] }>();
  private tagIndex = new Map<string, Set<string>>();

  get(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expires < Date.now()) {
      this.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: unknown, ttlSeconds: number, tags: string[]) {
    this.delete(key);
    this.entries.set(key, { value, expires: Date.now() + ttlSeconds * 1000, tags });
    for (const tag of tags) {
      if (!this.tagIndex.has(tag)) this.tagIndex.set(tag, new Set());
      this.tagIndex.get(tag)!.add(key);
    }
    if (this.entries.size > 10_000) this.evict();
  }

  private delete(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    for (const tag of entry.tags) this.tagIndex.get(tag)?.delete(key);
  }

  private evict() {
    const nowMs = Date.now();
    for (const [key, entry] of this.entries) if (entry.expires < nowMs) this.delete(key);
    // Still too big: drop the oldest (Map keeps insertion order).
    for (const key of this.entries.keys()) {
      if (this.entries.size <= 8_000) break;
      this.delete(key);
    }
  }

  invalidateTags(tags: string[]) {
    let count = 0;
    for (const tag of tags) {
      for (const key of [...(this.tagIndex.get(tag) ?? [])]) {
        this.delete(key);
        count++;
      }
      this.tagIndex.delete(tag);
    }
    return count;
  }

  clear() {
    this.entries.clear();
    this.tagIndex.clear();
  }

  size() {
    return this.entries.size;
  }
}

const store: CacheStore = new MemoryStore();
const stats = { hits: 0, misses: 0, sets: 0, invalidations: 0, perModel: {} as Record<string, { hits: number; misses: number }> };

const bump = (model: string, field: "hits" | "misses") => {
  stats.perModel[model] ??= { hits: 0, misses: 0 };
  stats.perModel[model][field]++;
};

/** The tag of the answers that read a table. */
export const tableTag = (table: string) => `table:${table.toLowerCase()}`;

export const cache = {
  get(model: string, key: string) {
    const value = store.get(key);
    if (value === undefined) {
      stats.misses++;
      bump(model, "misses");
    } else {
      stats.hits++;
      bump(model, "hits");
    }
    return value;
  },
  set(key: string, value: unknown, ttl: number, tags: string[]) {
    stats.sets++;
    store.set(key, value, ttl, tags);
  },
  /**
   * Called on every write to a table: drops every cached answer that read it, or read a table the
   * database changes with it (see affectedTables). `deleted`: rows were deleted, not only added or changed.
   */
  invalidateTable(table: string, deleted: boolean) {
    const n = store.invalidateTags([...affectedTables(table, deleted)].map(tableTag));
    stats.invalidations += n;
    return n;
  },
  /** For extensions that write to a model's table with their own SQL. */
  invalidateModel(model: string) {
    const row = get<{ table_name: string }>(`SELECT table_name FROM _sr_models WHERE name = ?`, [model]);
    return cache.invalidateTable(row?.table_name ?? model, true);
  },
  clear() {
    store.clear();
  },
  stats() {
    const total = stats.hits + stats.misses;
    return { ...stats, entries: store.size(), hitRate: total ? stats.hits / total : 0 };
  },
  resetStats() {
    Object.assign(stats, { hits: 0, misses: 0, sets: 0, invalidations: 0, perModel: {} });
  },
};
