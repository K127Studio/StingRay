/**
 * A process that only reads a SQLite file, for the questions that take long: node:sqlite stops everything else while it
 * looks, and here it stops only itself. It is started by readers.ts, and being a process it can be stopped halfway.
 *
 * Nothing but node: in the imports, and only types that are erased: in development Node runs this file as it is.
 */
import { DatabaseSync } from "node:sqlite";

export type Question =
  | { op: "all"; sql: string; params: any[] }
  | { op: "get"; sql: string; params: any[] }
  | { op: "each"; sql: string; sets: any[][] }
  /** One column of whole numbers, as they come. */
  | { op: "ids"; sql: string; params: any[] }
  /** Two columns, a value and a whole number, in order of value: the numbers of each value. */
  | { op: "groups"; sql: string; params: any[]; most: number };

/** The numbers of the value `i` go from `ends[i - 1]` to `ends[i]`. Null: too many values. */
export type Groups = { values: any[]; ends: Uint32Array; ids: Uint32Array } | null;

const [file] = process.argv.slice(2);
const db = new DatabaseSync(file, { readOnly: true });
// The file as part of the memory: reading a whole table takes a quarter of the time, and the system lends the memory and
// takes it back. A disk that fails would stop the process that does this, so the server itself does not.
db.exec("PRAGMA busy_timeout = 5000; PRAGMA cache_size = -8192; PRAGMA mmap_size = 2147418112");

/** A list of numbers that grows, without an object for each. */
function numbers() {
  let list = new Uint32Array(1024);
  let size = 0;
  return {
    add(n: unknown) {
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error("not a number that fits");
      if (size === list.length) {
        const larger = new Uint32Array(size * 2);
        larger.set(list);
        list = larger;
      }
      list[size++] = n;
    },
    size: () => size,
    all: () => list.slice(0, size),
  };
}

function answer(q: Question): unknown {
  const statement = db.prepare(q.sql);
  if (q.op === "all") return statement.all(...q.params);
  if (q.op === "get") return statement.get(...q.params);
  if (q.op === "each") return q.sets.map((params) => statement.all(...params));
  const ids = numbers();
  if (q.op === "ids") {
    for (const row of statement.iterate(...q.params)) ids.add(row.id);
    return ids.all();
  }
  const values: unknown[] = [];
  const ends = numbers();
  for (const row of statement.iterate(...q.params)) {
    if (!values.length || row.value !== values[values.length - 1]) {
      if (values.length) ends.add(ids.size());
      if (values.length >= q.most) return null;
      values.push(row.value);
    }
    ids.add(row.id);
  }
  if (values.length) ends.add(ids.size());
  return { values, ends: ends.all(), ids: ids.all() };
}

process.on("message", (question: Question) => {
  const from = performance.now();
  let reply: object;
  try {
    const value = answer(question);
    reply = { value, ms: performance.now() - from };
  } catch (error) {
    const { message, code, errcode } = error as Error & { code?: string; errcode?: number };
    reply = { error: { message, code, errcode }, ms: performance.now() - from };
  }
  process.send!(reply);
});
// The server decides when to stop, and it may still be answering when Ctrl+C reaches both.
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
process.on("disconnect", () => process.exit());
process.send!({ ready: true });
