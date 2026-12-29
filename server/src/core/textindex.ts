import { all, db, get, q } from "./db.js";
import { fieldOf, listModels } from "./registry.js";
import type { ModelDef } from "./types.js";

/**
 * Indexes for a piece of text anywhere in a value: `_contains`, `_startsWith` and `_endsWith` on fields with `textIndex`.
 * Each is an FTS5 table of every three characters in a row, `_sr_fts_<table>.<field>.tri` (the prefix that backups leave
 * out; a name with a dot is never one of a model), whose rowid is that of the record. Triggers keep it current, so
 * writes that do not go through Stingray count too. It is derived data: rebuilt when it does not match, never migrated.
 */

const SUFFIX = ".tri";
const nameOf = (table: string, field: string) => `_sr_fts_${table}.${field}${SUFFIX}`;
/** The column that is the rowid: an integer key is, a text one is not. */
const rowidOf = (model: ModelDef) => (model.primaryKeyType === "TEXT" ? "_rowid_" : q(model.primaryKey));

/** Indexes known to match their table: a query uses no other. */
const ready = new Set<string>();

function triggersOf(model: ModelDef, field: string): Map<string, string> {
  const index = nameOf(model.table, field);
  const [table, column, id] = [q(model.table), q(field), rowidOf(model)];
  const remove = (row: string) => `DELETE FROM ${q(index)} WHERE rowid = ${row}.${id};`;
  const add = `INSERT INTO ${q(index)} (rowid, t) VALUES (new.${id}, new.${column});`;
  return new Map([
    // The first DELETE is for INSERT OR REPLACE, which takes the old row away without telling the triggers.
    [`${index}.ai`, `AFTER INSERT ON ${table} BEGIN ${remove("new")} ${add} END`],
    [`${index}.ad`, `AFTER DELETE ON ${table} BEGIN ${remove("old")} END`],
    [`${index}.au`, `AFTER UPDATE OF ${q(model.primaryKey)}, ${column} ON ${table} WHEN old.${id} IS NOT new.${id} OR old.${column} IS NOT new.${column} BEGIN ${remove("old")} ${remove("new")} ${add} END`],
  ].map(([name, rest]) => [name, `CREATE TRIGGER ${q(name)} ${rest}`]));
}

function build(model: ModelDef, field: string, triggers: Map<string, string>) {
  const index = nameOf(model.table, field);
  db.exec("SAVEPOINT textindex");
  try {
    for (const name of triggers.keys()) db.exec(`DROP TRIGGER IF EXISTS ${q(name)}`);
    db.exec(`DROP TABLE IF EXISTS ${q(index)}`);
    db.exec(`CREATE VIRTUAL TABLE ${q(index)} USING fts5(t, content = '', contentless_delete = 1, tokenize = 'trigram')`);
    db.exec(`INSERT INTO ${q(index)} (rowid, t) SELECT ${rowidOf(model)}, ${q(field)} FROM ${q(model.table)}`);
    for (const sql of triggers.values()) db.exec(sql);
    db.exec("RELEASE textindex");
  } catch (error) {
    db.exec("ROLLBACK TO textindex; RELEASE textindex");
    throw error;
  }
}

/**
 * Whether the index holds the rows of the table. The last row is enough: with a text key, a VACUUM may number the rows
 * again, which closes the gaps and so moves the last one.
 */
function sameRows(model: ModelDef, field: string) {
  const last = (table: string, id: string) => get<{ n: number | null }>(`SELECT MAX(${id}) AS n FROM ${q(table)}`)!.n;
  return last(model.table, rowidOf(model)) === last(`${nameOf(model.table, field)}_docsize`, "id");
}

/** Makes the text indexes match the schema. At the start, after a restore and after each change of a model. */
export function syncTextIndexes() {
  const existing = new Map(all<{ name: string; sql: string }>(`SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'trigger')`).map((o) => [o.name, o.sql]));
  const wanted = new Set<string>();
  for (const model of listModels()) {
    if (model.introspected || !existing.has(model.table)) continue;
    for (const field of model.fields.filter((f) => f.textIndex).map((f) => f.name)) {
      const index = nameOf(model.table, field);
      const triggers = triggersOf(model, field);
      wanted.add(index);
      // A rebuild of the table drops the triggers, a rename rewrites them: either way they are no longer the same.
      if (existing.has(index) && [...triggers].every(([name, sql]) => existing.get(name) === sql) && (ready.has(index) || sameRows(model, field))) {
        ready.add(index);
        continue;
      }
      ready.delete(index);
      try {
        build(model, field, triggers);
        ready.add(index);
      } catch (error) {
        console.warn(`[stingray] text index of ${model.name}.${field}:`, (error as Error).message);
      }
    }
  }
  for (const name of existing.keys()) {
    const index = /^(_sr_fts_.+\.tri)(\.a[iud])?$/.exec(name);
    if (!index || wanted.has(index[1])) continue;
    ready.delete(index[1]);
    db.exec(`DROP ${index[2] ? "TRIGGER" : "TABLE"} IF EXISTS ${q(name)}`);
  }
}

/** With more records than this, going through the table finds a page sooner than collecting and sorting them all. */
const COMMON = 5000;

/**
 * A condition that leaves only the records whose field may contain `text`, to add to the exact one; null when the index
 * is of no use: none on the field, fewer than three characters, or a text in too many records.
 */
export function textIndexClause(model: ModelDef, field: string, alias: string, text: string): { where: string; param: string } | null {
  if (!fieldOf(model, field)?.textIndex || [...text].length < 3 || text.includes("\0")) return null;
  const index = nameOf(model.table, field);
  if (!ready.has(index)) return null;
  const param = `"${text.replace(/"/g, '""')}"`;
  const found = get<{ n: number }>(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${q(index)} WHERE ${q(index)} MATCH ? LIMIT ${COMMON + 1})`, [param])!.n;
  if (found > COMMON) return null;
  return { where: `${alias}.${rowidOf(model)} IN (SELECT rowid FROM ${q(index)} WHERE ${q(index)} MATCH ?)`, param };
}
