import { all, get } from "./db.js";

/**
 * What else changes when a table is written, and what a piece of SQL reads. It comes from the
 * database itself (foreign keys, triggers, views), so it also holds for tables Stingray did not create.
 * Names are lower case: SQLite does not tell "Posts" from "posts".
 */
interface Graph {
  version: number;
  names: string[];
  /** View → tables and views its SQL names. */
  views: Map<string, string[]>;
  /** Table → tables its triggers name. */
  triggers: Map<string, string[]>;
  /** Table → tables with a foreign key to it, and what the key does there. */
  children: Map<string, { table: string; onDelete: string; onUpdate: string }[]>;
}

let graph: Graph | null = null;

const push = <T>(map: Map<string, T[]>, key: string, ...values: T[]) => void map.set(key, [...(map.get(key) ?? []), ...values]);
/** Names that appear in the SQL. One too many only costs a cached answer; one too few would leave it old. */
const namesIn = (sql: string, names: string[]) => names.filter((n) => sql.toLowerCase().includes(n));

function current(): Graph {
  const version = get<{ schema_version: number }>(`PRAGMA schema_version`)!.schema_version;
  if (graph?.version === version) return graph;
  // Not the triggers of the text indexes: they change nothing that a query can show.
  const objects = all<{ type: string; name: string; tbl_name: string; sql: string | null }>(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE '%.tri.a_'`);
  const names = objects.filter((o) => o.type !== "trigger").map((o) => o.name.toLowerCase());
  const next: Graph = { version, names, views: new Map(), triggers: new Map(), children: new Map() };
  for (const o of objects) {
    if (o.type === "view") next.views.set(o.name.toLowerCase(), namesIn(o.sql ?? "", names));
    if (o.type === "trigger") push(next.triggers, o.tbl_name.toLowerCase(), ...namesIn(o.sql ?? "", names));
  }
  for (const k of all<{ child: string; parent: string; on_delete: string; on_update: string }>(
    `SELECT m.name AS child, f."table" AS parent, f.on_delete, f.on_update FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f WHERE m.type = 'table'`,
  ))
    push(next.children, k.parent.toLowerCase(), { table: k.child.toLowerCase(), onDelete: k.on_delete.toUpperCase(), onUpdate: k.on_update.toUpperCase() });
  return (graph = next);
}

const changes = (action: string) => action === "CASCADE" || action === "SET NULL" || action === "SET DEFAULT";

/**
 * The tables a write to `table` can change: the table, those its triggers name and, when rows were
 * deleted, those the foreign keys empty (SET NULL) or delete from in turn (CASCADE).
 */
export function affectedTables(table: string, deleted: boolean): Set<string> {
  const { triggers, children } = current();
  /** Table → whether its deletions were followed too. */
  const seen = new Map<string, boolean>();
  const visit = (name: string, rowsDeleted: boolean) => {
    if (seen.has(name) && (seen.get(name) || !rowsDeleted)) return;
    seen.set(name, rowsDeleted);
    // A trigger may do anything to the tables it names, deleting included.
    for (const t of triggers.get(name) ?? []) visit(t, true);
    for (const c of children.get(name) ?? []) {
      if (rowsDeleted && changes(c.onDelete)) visit(c.table, c.onDelete === "CASCADE");
      if (changes(c.onUpdate)) visit(c.table, false);
    }
  };
  visit(table.toLowerCase(), deleted);
  return new Set(seen.keys());
}

/** The tables that the subqueries of a computed field read, through views too. */
export function tablesReadBy(expression: string): Set<string> {
  const out = new Set<string>();
  if (!/\bselect\b/i.test(expression)) return out;
  const { names, views } = current();
  const visit = (name: string) => {
    if (out.has(name)) return;
    out.add(name);
    views.get(name)?.forEach(visit);
  };
  namesIn(expression, names).forEach(visit);
  return out;
}

/** Whether the value of a computed field changes by itself, with nobody writing. */
export const isTimeDependent = (expression: string) => /'now'|\bcurrent_(date|time|timestamp)\b|\brandom(blob)?\s*\(|\b(date|time|datetime|julianday|unixepoch)\s*\(\s*\)/i.test(expression);
