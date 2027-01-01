import { currentDatabase, database } from "../lib/db/index.js";
import type { Database } from "../lib/db/types.js";

/**
 * How a page of records is looked for. The filter says what is found; here it is only decided where to start:
 *
 *   order   go through the records in the order asked, until the page is full. Quick when many match.
 *   links   take the records a relation leads to, then put them in order. Quick when few do.
 *
 * The choice comes from what the database holds (how many records, how many links), never from the kind of model, and
 * both ways give the same answer: a number a minute old can make a page slower, not wrong.
 */

/** A relation in a filter: the object that has it, and its name in there. */
export interface Point {
  holder: object;
  relation: string;
}
/** Relations to start from. All of them together: they are the sides of an `_or`. */
export type Start = Point[];

export interface Question {
  table: string;
  /** Records to go through at least: those skipped and those of the page. */
  need: number;
  /** The first column of the order; null when it is not a column. */
  order: string | null;
  /** Whether the total is asked too. */
  total: boolean;
  /** Where it could start from. */
  starts: Start[];
}
export interface Plan {
  page: Start | null;
  total: Start | null;
}
export const NO_PLAN: Plan = { page: null, total: null };

/** Below this many records any way is quick, and asking first would be the slowest part. */
const SMALL = 1000;
/** With more links than a quarter of the records reading them all is as good, and counting more than this takes too long. */
const MOST_LINKS = (records: number) => Math.min(Math.ceil(records / 4), 100_000);

const REMEMBER = 60_000;
const LIMIT = 5000;
type Known = Map<string, { value: Promise<unknown>; until: number }>;
/** What is known of each database: data can move to another one while the server runs. */
const memory = new WeakMap<Database, Known>();

/** Keeps an answer for a minute. Only for what decides how to look, never for what is found. */
export function remembered<T>(key: string, ask: () => Promise<T>): Promise<T> {
  const db = currentDatabase();
  let known = memory.get(db);
  if (!known) memory.set(db, (known = new Map()));
  const at = known.get(key);
  if (at && at.until > Date.now()) return at.value as Promise<T>;
  if (known.size >= LIMIT) known.clear();
  const value = ask();
  known.set(key, { value, until: Date.now() + REMEMBER });
  value.catch(() => known.delete(key));
  return value;
}

/**
 * `count`: the query that finds one row for each link, and its values. Counting stops at the limit, which is part of
 * what is remembered: "more than 1000" does not answer "fewer than 5000?".
 */
export async function plan(q: Question, count: (point: Point) => Promise<{ sql: string; params: unknown[] }>): Promise<Plan> {
  if (!q.starts.length) return NO_PLAN;
  // A rough number, or none: a table that was never looked at, or a view.
  const records = (await remembered(`rows ${q.table}`, () => database.rowCount(q.table))) ?? 1_000_000;
  if (records <= SMALL) return NO_PLAN;

  const share = MOST_LINKS(records);
  const sorted = q.order !== null && (await remembered(`sorted ${q.table} ${q.order}`, () => database.startsIndex(q.table, q.order!)));
  // In order, a page is full after need × records / links of them; from the links, after all the links.
  const forPage = sorted ? Math.min(share, Math.max(q.need, Math.ceil(Math.sqrt((q.need * records) / database.sql.linkCost)))) : share;
  const limit = q.total ? share : forPage;

  let best: Start | null = null;
  let fewest = Infinity;
  for (const start of q.starts) {
    let links = 0;
    for (const point of start) {
      const { sql, params } = await count(point);
      links += await remembered(`links ${limit} ${sql} ${JSON.stringify(params)}`, async () => (await database.getOne<{ n: number }>(`SELECT COUNT(*) AS n FROM (${sql} LIMIT ${limit + 1}) counted`, params))!.n);
      if (links > limit) break;
    }
    if (links < fewest) [best, fewest] = [start, links];
  }
  return { page: fewest <= forPage ? best : null, total: fewest <= share ? best : null };
}
