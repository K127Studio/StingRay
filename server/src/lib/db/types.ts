/**
 * What a database has to do for Stingray. sqlite.ts and postgres.ts each implement it, and nothing outside this folder
 * knows which one is in use: the rest of the engine calls getAll, getOne, run… from index.ts.
 *
 * SQL is written once, with `?` for the values and double quotes for names. What the two write differently is asked to
 * `sql` (a piece of a query) or to a function here (the list of columns, a search index…).
 */
export interface Database {
  readonly kind: "sqlite" | "postgres";

  getAll<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>;
  getOne<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  /** A write. `changes`: the rows it touched. */
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  /** An INSERT of one row in a table that numbers them: gives back the number. `key`: its column. */
  insert(sql: string, params?: unknown[], key?: string): Promise<number>;
  /** The same query with several sets of values, in order. */
  getEach<T = Record<string, any>>(sql: string, sets: unknown[][]): Promise<T[][]>;
  /** Questions that do not need each other's answers: together when the database can, one after the other when it cannot. */
  together<T>(jobs: (() => Promise<T>)[]): Promise<T[]>;
  /** The same write with several sets of values. */
  runEach(sql: string, sets: unknown[][]): Promise<void>;
  /** Statements without values, separated by semicolons: tables, indexes, triggers. */
  exec(sql: string): Promise<void>;
  /**
   * Everything `fn` writes, or nothing. Inside another transaction it is a part of it that can fail alone.
   * `rebuild`: tables are replaced by a copy, so foreign keys are checked at the end instead of at each statement.
   */
  transaction<T>(fn: () => T | Promise<T>, options?: { rebuild?: boolean }): Promise<T>;
  close(): Promise<void>;

  readonly sql: Dialect;
  readonly rowSets?: RowSets;
  /** Milliseconds the database itself took for this query the last time, the wait for its turn left out; 0 when nobody knows. */
  lastTook?(sql: string): number;
  /** What a write refused, when the reason is a rule of the table; null for any other error. */
  violation(error: unknown): Violation | null;

  /* ---------- what is in the database */
  /** Server or library, and version. */
  version(): Promise<string>;
  tables(): Promise<{ name: string; view: boolean }[]>;
  tableExists(table: string): Promise<boolean>;
  columns(table: string): Promise<ColumnInfo[]>;
  /** Adds the column when the table does not have it. `type`: as in a CREATE TABLE of Stingray's own tables. */
  addColumn(table: string, column: string, type: string): Promise<boolean>;
  foreignKeys(table: string): Promise<ForeignKey[]>;
  /** The columns that are unique by themselves. */
  uniqueColumns(table: string): Promise<string[]>;
  indexes(table: string): Promise<string[]>;
  /** A new table. */
  createTable(table: string, columns: Column[]): string;
  /** What takes a table from the columns it has to other ones, keeping the data. `rebuild`: see transaction. */
  alterTable(table: string, before: Column[], after: Column[]): Promise<{ statements: string[]; rebuild: boolean }>;
  /** Whether an index starts with the column. `whole`: only those on every row of the table. */
  startsIndex(table: string, column: string, whole?: boolean): Promise<boolean>;
  /** About how many rows, without counting them; null when nobody knows. */
  rowCount(table: string): Promise<number | null>;
  /** Changes when the structure does; what was read with the same one still holds. */
  structureVersion(): Promise<number>;
  structure(): Promise<Structure>;
  /** How the values are spread, which the planner needs to choose an index. `everything`: every table, not only those that changed a lot. */
  optimize(everything?: boolean): Promise<void>;

  /** Inside a transaction: waits for the others that asked for the same name, until they end. */
  lock(name: string): Promise<void>;

  /* ---------- moving everything from one database to another */
  /** What `fn` reads is all of the same moment, whatever others write meanwhile. */
  snapshot<T>(fn: () => Promise<T>): Promise<T>;
  /** The rows of a table, some at a time. Inside a snapshot. */
  batches(table: string, columns: string[]): AsyncIterable<Record<string, any>[]>;
  /** Many new rows. */
  load(table: string, columns: string[], rows: Record<string, any>[]): Promise<void>;
  /** Inside a transaction: "this row points at that one" is checked after `fn`, so tables fill in any order. */
  withoutKeys<T>(fn: () => Promise<T>): Promise<T>;
  /** Views, triggers and keys of others that go away when these tables are dropped, and how to put them back. */
  attached(tables: string[]): Promise<{ name: string; sql: string }[]>;
  /** The last number given to a row, by table: a deleted record's number is never given again. */
  counters(): Promise<Map<string, number>>;
  setCounter(table: string, key: string, last: number): Promise<void>;

  /* ---------- search */
  search: SearchTables;
  /** Makes the indexes for a piece of text anywhere in a value match this list. */
  syncTextIndexes(wanted: TextIndex[]): Promise<void>;
  /**
   * A condition that leaves only the rows whose column may contain `text`, to add to the exact one. Null when it is of
   * no use, or when the planner does it alone.
   */
  textCondition(index: TextIndex, text: string): Promise<{ where: (alias: string) => string; param: string } | null>;
}

/** Records as numbers, to keep in memory and cross there. Only where the database does not do it well alone. */
export interface RowSets {
  /** Of a table, in a query. */
  id: string;
  /**
   * Changes whenever one of these tables is written, by anybody; null while something is being written. What was read
   * after asking for it, and with the same one now, still holds.
   */
  version(tables: string[]): string | null;
  /** `sql`: gives a column `id`. */
  ids(sql: string, params: unknown[]): Promise<Uint32Array>;
  /** `sql`: gives `value` and `id`, in order of value. Null with more than `most` values. */
  groups(sql: string, params: unknown[], most: number): Promise<{ values: any[]; ends: Uint32Array; ids: Uint32Array } | null>;
}

/** Pieces of SQL that change from one database to the other. */
export interface Dialect {
  /** The CREATE TABLE (or column) of Stingray, written for SQLite, with the types of this database. */
  ddl(statement: string): string;
  /** `column = ?` for text where capitals do not count. */
  sameText(column: string): string;
  /** `column LIKE ?` where capitals do not count. `escape`: a `\` before a % or _ looks for the sign itself. */
  like(column: string, escape?: boolean): string;
  /** Whether a list stored as JSON has the value `?`. */
  jsonHas(column: string): string;
  /** A condition that is true for almost every row: asks not to use an index for it. */
  common(column: string): string;
  /** The same value in an ORDER BY, but never read from an index in that order: the rows are found first, then sorted. */
  sortLater(expression: string): string;
  /** `column` is one of what the query finds, which is little: the query first, then its rows. */
  among(column: string, query: string): string;
  /** Collecting and sorting a record that a link leads to costs this many times looking at the next one in order. Measured: benchmarks/shapes.mjs. */
  linkCost: number;
  /** Joins `right` starting from the rows of `left`, which are few. */
  joinFrom(left: string, right: string, on: string): string;
  /** One item of an ORDER BY: rows without a value come first going up, last going down. */
  order(expression: string, direction: "asc" | "desc", nullable: boolean): string;
  /** The columns of an index that follows that order. `key`: the primary key, when pages end their order with it. */
  indexColumns(columns: { name: string; nullable: boolean }[], key: { name: string; text: boolean } | null): string;
  /** At the end of a SELECT inside a transaction: whoever else wants the row waits for its end. */
  lockRow: string;
  /** At the end of an INSERT or UPDATE: the row as written, in the same trip. Empty where reading it again costs nothing. */
  returning: string;
  /** Whether a value of the wrong type is an error (text compared with a number) instead of just different. */
  strict: boolean;
  /** Whether a table may point at one that does not exist yet. */
  keysFirst: boolean;
  /** A name as the database keeps it, to compare with the names it lists. */
  name(name: string): string;
}

/** For `together`, with one connection. */
export async function inTurn<T>(jobs: (() => Promise<T>)[]): Promise<T[]> {
  const out: T[] = [];
  for (const job of jobs) out.push(await job());
  return out;
}

/** A column of a table made by Stingray. */
export interface Column {
  name: string;
  type: "INTEGER" | "REAL" | "TEXT";
  /** The primary key; numbered by the database when INTEGER. */
  key?: boolean;
  required?: boolean;
  unique?: boolean;
  /** As SQL. */
  default?: string | null;
  /** As SQL. */
  check?: string;
  references?: { table: string; column: string; onDelete: string };
}

export interface Violation {
  kind: "unique" | "foreignKey" | "notNull" | "check";
  message: string;
}

export interface ColumnInfo {
  name: string;
  type: string;
  required: boolean;
  /** As SQL. */
  default: string | null;
  /** Part of the primary key. */
  key: boolean;
}

export interface ForeignKey {
  column: string;
  table: string;
  target: string | null;
  onDelete: string;
  onUpdate: string;
}

export interface Structure {
  objects: { type: "table" | "view" | "trigger"; name: string; table: string; sql: string }[];
  keys: { child: string; parent: string; onDelete: string; onUpdate: string }[];
}

/** One table per model, one column of text per field (f0, f1…). */
export interface SearchTables {
  /** A new empty one, in place of the one there was. */
  create(table: string, fields: number): Promise<void>;
  drop(table: string): Promise<void>;
  add(table: string, rows: { id: string; texts: string[] }[]): Promise<void>;
  /** The words of a record in place of those it had. */
  put(table: string, row: { id: string; texts: string[] }): Promise<void>;
  remove(table: string, id: string): Promise<void>;
  /**
   * The rows where every word starts a word of the `fields`, best first. `key`: the record's key, as an expression.
   * Each of `where` and `rank` holds one `?`, for `param`.
   */
  match(table: string, fields: number[], words: string[], key: string): { where: string; rank: string; param: string };
}

/** An index for a piece of text in a column. `key`: the primary key of the table, `textKey` when it is not a number. */
export interface TextIndex {
  table: string;
  column: string;
  key: string;
  textKey: boolean;
}

/** A name in SQL. */
export const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** The date as it is stored everywhere. */
export const now = () => new Date().toISOString();

/** Neither database gets booleans or objects: 0 and 1, and JSON as text. */
export function toParam(value: unknown): string | number | bigint | Uint8Array | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return value;
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "string") return value;
  return String(value);
}
