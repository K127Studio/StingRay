import { currentDatabase } from "../lib/db/index.js";
import type { Database, RowSets } from "../lib/db/types.js";
import { Bitmap } from "./bitmap.js";
import { writersOf } from "./dependencies.js";

/**
 * Filters kept in memory as sets of records, for questions that cross several of them and take the database long: tag A
 * and tag B and a category, counted, in order, with how many records each other tag would leave.
 *
 * Each condition is one set, which the database finds as it would for a query, so what a condition means is written in
 * one place only. They are made beside the server, never while somebody waits: until they are ready, and whenever a
 * table they read has been written, the question goes to the database as before.
 */

/** What a filter comes down to. A leaf: its SQL, which gives a column `id`, and the tables it reads. */
export type SetFilter = { leaf: { sql: string; params: unknown[]; tables: string[] } } | { and: SetFilter[] } | { or: SetFilter[] };

/** All the records of a table in one order. */
interface Order {
  ids: Uint32Array;
  /** The place of each record, by its number. */
  place: Uint32Array;
}
/** The records of each value, most frequent or not. */
export type Values = { value: any; set: Bitmap }[];

interface Entry {
  version: string;
  /** Null: it cannot be made, or takes too much. */
  value: Bitmap | Order | Values | null;
  bytes: number;
}
interface Shelf {
  entries: Map<string, Entry>;
  bytes: number;
  /** Since when nothing was written in these tables. */
  quiet: Map<string, { version: string; since: number }>;
  waiting: Set<string>;
  work: Promise<void>;
}

const MEMORY = 64 * 1024 * 1024;
/** Tables written more often than this are left to the database: the sets would be thrown away before being of use. */
const QUIET_MS = 1000;
/** And at least this many times what making the last one took. */
const WORTH = 20;
const MOST_WAITING = 200;
/** A field with more different values than this is not one to choose from. */
const MOST_VALUES = 5000;

const shelves = new WeakMap<Database, Shelf>();
let lastTook = 0;

function shelfOf(db: Database): Shelf {
  let shelf = shelves.get(db);
  if (!shelf) shelves.set(db, (shelf = { entries: new Map(), bytes: 0, quiet: new Map(), waiting: new Set(), work: Promise.resolve() }));
  return shelf;
}

function put(shelf: Shelf, key: string, entry: Entry) {
  shelf.bytes += entry.bytes - (shelf.entries.get(key)?.bytes ?? 0);
  shelf.entries.delete(key);
  shelf.entries.set(key, entry);
  // The ones used longest ago first.
  for (const [old, { bytes }] of shelf.entries) {
    if (shelf.bytes <= MEMORY && shelf.entries.size <= 5000) break;
    shelf.entries.delete(old);
    shelf.bytes -= bytes;
  }
}

/** Answers that came from sets since the start, and what is kept now. */
let answered = 0;
export const noteAnswer = () => void answered++;
export const setStats = () => {
  const shelf = shelves.get(currentDatabase());
  return { answers: answered, sets: shelf?.entries.size ?? 0, bytes: shelf?.bytes ?? 0 };
};

/** One moment of the database, in which sets can be asked for. Null when it has none, or is being written. */
export async function openSets(tables: string[]): Promise<Sets | null> {
  const db = currentDatabase();
  const source = db.rowSets;
  if (!source) return null;
  const writers = new Map<string, string[]>();
  for (const t of tables) writers.set(t, await writersOf(t));
  return source.version([]) === null ? null : new Sets(shelfOf(db), source, writers);
}

export class Sets {
  /** Something asked for is not ready. */
  missing = false;

  constructor(
    private readonly shelf: Shelf,
    private readonly source: RowSets,
    private readonly writers: Map<string, string[]>,
  ) {}

  private find<T extends Bitmap | Order | Values>(key: string, tables: string[], make: () => Promise<{ value: T | null; bytes: number }>): T | null {
    const { shelf, source } = this;
    const versionNow = () => source.version(tables.flatMap((t) => this.writers.get(t) ?? [t]));
    const version = versionNow();
    const entry = shelf.entries.get(key);
    if (version !== null && entry?.version === version) {
      shelf.entries.delete(key);
      shelf.entries.set(key, entry);
      if (!entry.value) this.missing = true;
      return entry.value as T | null;
    }
    this.missing = true;
    if (version === null) return null;
    const names = tables.join();
    let quiet = shelf.quiet.get(names);
    if (quiet?.version !== version) shelf.quiet.set(names, (quiet = { version, since: Date.now() }));
    if (shelf.waiting.has(key) || shelf.waiting.size >= MOST_WAITING || Date.now() - quiet.since < Math.max(QUIET_MS, lastTook * WORTH)) return null;
    shelf.waiting.add(key);
    // One after the other: the readers are there for the questions first.
    shelf.work = shelf.work.then(async () => {
      try {
        // Taken before: what is written while it is made leaves it old, never wrongly new.
        const before = versionNow();
        if (before === null) return;
        const from = performance.now();
        const made = await make().catch(() => ({ value: null, bytes: 0 }));
        lastTook = performance.now() - from;
        put(shelf, key, { version: before, ...made });
      } finally {
        shelf.waiting.delete(key);
      }
    });
    return null;
  }

  /** The records a filter leaves; null when some of it is not ready. */
  of(filter: SetFilter): Bitmap | null {
    if ("leaf" in filter) {
      const { sql, params, tables } = filter.leaf;
      return this.find(`set ${sql} ${JSON.stringify(params)}`, tables, async () => {
        const value = Bitmap.from(await this.source.ids(sql, params));
        return { value, bytes: value.bytes };
      });
    }
    const all = "and" in filter;
    // Every one is asked for, also after one is missing: they get ready together.
    const sets = (all ? filter.and : filter.or).map((f) => this.of(f));
    if (!sets.length || sets.some((s) => !s)) return null;
    const ready = sets as Bitmap[];
    return all ? ready.sort((a, b) => a.size - b.size).reduce((a, b) => a.and(b)) : ready.reduce((a, b) => a.or(b));
  }

  /** `sql`: every record of the table in the order asked. */
  order(sql: string, table: string): Order | null {
    return this.find(`order ${sql}`, [table], async () => {
      const ids = await this.source.ids(sql, []);
      const last = ids.reduce((a, b) => Math.max(a, b), 0);
      // Numbers far apart: the places would be mostly empty.
      if (last > ids.length * 8 + 100_000) return { value: null, bytes: 0 };
      const place = new Uint32Array(last + 1);
      ids.forEach((id, i) => void (place[id] = i));
      return { value: { ids, place }, bytes: ids.byteLength + place.byteLength };
    });
  }

  /** `sql`: a value and a record in each row, in order of value. */
  values(sql: string, params: unknown[], tables: string[]): Values | null {
    return this.find(`values ${sql} ${JSON.stringify(params)}`, tables, async () => {
      const groups = await this.source.groups(sql, params, MOST_VALUES);
      if (!groups) return { value: null, bytes: 0 };
      const value = groups.values.map((v, i) => ({ value: v, set: Bitmap.from(groups.ids.slice(i ? groups.ends[i - 1] : 0, groups.ends[i])) }));
      return { value, bytes: value.reduce((sum, v) => sum + v.set.bytes + 64, 0) };
    });
  }
}

/** The records of a set from `skip` on, `take` of them, in that order. */
export function pageOf(set: Bitmap, { ids, place }: Order, skip: number, take: number): number[] {
  const need = Math.min(set.size, skip + take);
  if (need <= skip) return [];
  const out: number[] = [];
  // Many: going through the order finds them soon. Few: taking them all and sorting is less.
  if (need * (ids.length / set.size) < set.size * 8) {
    let n = 0;
    for (let i = 0; i < ids.length && n < need; i++) if (set.has(ids[i]) && n++ >= skip) out.push(ids[i]);
    return out;
  }
  const places = new Uint32Array(set.size);
  let n = 0;
  set.forEach((id) => void (places[n++] = place[id]));
  places.sort();
  for (let i = skip; i < need; i++) out.push(ids[places[i]]);
  return out;
}
