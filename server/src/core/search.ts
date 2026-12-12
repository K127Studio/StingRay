import { all, db, get, q, run } from "./db.js";
import { listModels } from "./registry.js";
import { richTextPlain } from "./richtext.js";
import type { ModelDef } from "./types.js";

/**
 * Full-text search on SQLite FTS5. Each model with search on gets a `_sr_fts_<table>` index with one
 * column per chosen field (f0, f1…: rich text as plain text, translations included), so a search
 * only looks at the fields the caller may read: a hidden field must not answer "does it contain X?".
 * The index is derived data: it is rebuilt whenever the field list changes, never migrated.
 */

const ftsTable = (model: ModelDef) => `_sr_fts_${model.table}`;
// "v2": one column per field (v1 had a single body column). A new signature rebuilds the index.
const signature = (model: ModelDef) => JSON.stringify(["v2", ...model.search.fields]);
const columns = (model: ModelDef) => model.search.fields.map((_, i) => `f${i}`);

function ensureMeta() {
  db.exec(`CREATE TABLE IF NOT EXISTS _sr_fts_meta (model TEXT PRIMARY KEY, table_name TEXT NOT NULL, signature TEXT NOT NULL)`);
}

/** The text of each search field of a row, in model.search.fields order. */
function documentText(model: ModelDef, row: Record<string, any>): string[] {
  const parts = new Map<string, string[]>(model.search.fields.map((f) => [f, []]));
  const text = (f: string, v: unknown) => {
    if (v === null || v === undefined || v === "") return;
    const def = model.fields.find((x) => x.name === f);
    if (def?.type === "richtext") {
      let doc = v;
      if (typeof v === "string") {
        try {
          doc = JSON.parse(v);
        } catch {
          /* plain */
        }
      }
      parts.get(f)!.push(richTextPlain(doc));
    } else parts.get(f)!.push(String(v));
  };
  for (const f of model.search.fields) text(f, row[f]);
  if (model.i18n.enabled) {
    for (const t of all<{ data: string }>(`SELECT data FROM _sr_translations WHERE model = ? AND record_id = ?`, [model.name, String(row[model.primaryKey])])) {
      const data = JSON.parse(t.data);
      for (const f of model.search.fields) text(f, data[f]);
    }
  }
  return model.search.fields.map((f) => parts.get(f)!.join("\n"));
}

/** Creates, rebuilds or drops the model's index so it matches its search settings. */
export function syncSearch(model: ModelDef) {
  ensureMeta();
  const meta = get<{ table_name: string; signature: string }>(`SELECT table_name, signature FROM _sr_fts_meta WHERE model = ?`, [model.name]);
  if (!model.search.enabled) {
    if (meta) {
      db.exec(`DROP TABLE IF EXISTS ${q(`_sr_fts_${meta.table_name}`)}`);
      run(`DELETE FROM _sr_fts_meta WHERE model = ?`, [model.name]);
    }
    return;
  }
  const exists = !!get(`SELECT 1 FROM sqlite_master WHERE name = ?`, [ftsTable(model)]);
  if (meta && meta.signature === signature(model) && meta.table_name === model.table && exists) return;
  if (meta && meta.table_name !== model.table) db.exec(`DROP TABLE IF EXISTS ${q(`_sr_fts_${meta.table_name}`)}`);
  reindex(model);
}

/** Drops and refills the index from every row. */
export function reindex(model: ModelDef) {
  ensureMeta();
  const table = ftsTable(model);
  db.exec(`DROP TABLE IF EXISTS ${q(table)}`);
  const cols = columns(model);
  db.exec(`CREATE VIRTUAL TABLE ${q(table)} USING fts5(record_id UNINDEXED, ${cols.join(", ")}, tokenize = 'unicode61 remove_diacritics 2')`);
  const insert = db.prepare(insertSql(model));
  db.exec("BEGIN");
  try {
    for (const row of all(`SELECT * FROM ${q(model.table)}`)) insert.run(String(row[model.primaryKey]), ...documentText(model, row));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  run(`INSERT INTO _sr_fts_meta (model, table_name, signature) VALUES (?, ?, ?) ON CONFLICT(model) DO UPDATE SET table_name = excluded.table_name, signature = excluded.signature`, [
    model.name,
    model.table,
    signature(model),
  ]);
}

const insertSql = (model: ModelDef) => {
  const cols = columns(model);
  return `INSERT INTO ${q(ftsTable(model))} (record_id, ${cols.join(", ")}) VALUES (?${", ?".repeat(cols.length)})`;
};

export function dropSearch(modelName: string) {
  ensureMeta();
  const meta = get<{ table_name: string }>(`SELECT table_name FROM _sr_fts_meta WHERE model = ?`, [modelName]);
  if (meta) db.exec(`DROP TABLE IF EXISTS ${q(`_sr_fts_${meta.table_name}`)}`);
  run(`DELETE FROM _sr_fts_meta WHERE model = ?`, [modelName]);
}

/** Keeps one record's entry current (called after every write). */
export function indexRecord(model: ModelDef, id: string | number) {
  if (!model.search.enabled) return;
  const table = ftsTable(model);
  if (!get(`SELECT 1 FROM sqlite_master WHERE name = ?`, [table])) return syncSearch(model);
  run(`DELETE FROM ${q(table)} WHERE record_id = ?`, [String(id)]);
  const row = get(`SELECT * FROM ${q(model.table)} WHERE ${q(model.primaryKey)} = ?`, [id]);
  if (row) run(insertSql(model), [String(id), ...documentText(model, row)]);
}

export function unindexRecord(model: ModelDef, id: string | number) {
  if (!model.search.enabled) return;
  const table = ftsTable(model);
  if (get(`SELECT 1 FROM sqlite_master WHERE name = ?`, [table])) run(`DELETE FROM ${q(table)} WHERE record_id = ?`, [String(id)]);
}

/**
 * User words to an FTS5 query: every word must appear, as a prefix ("stin" finds "stingray").
 * Quoting each word keeps FTS5 operators typed by the user from breaking the query.
 */
export function ftsQuery(input: string): string | null {
  const words = String(input).match(/[\p{L}\p{N}_]+/gu)?.slice(0, 12) ?? [];
  return words.length ? words.map((w) => `"${w}"*`).join(" ") : null;
}

/**
 * WHERE fragment and the rank expression for a search on `alias`, or null for an empty query.
 * `hidden`: fields the caller may not read; their columns are left out of the match.
 */
export function searchClause(model: ModelDef, alias: string, input: string, hidden: string[] = []) {
  const words = ftsQuery(input);
  if (!words) return null;
  const visible = model.search.fields.map((f, i) => (hidden.includes(f) ? null : `f${i}`)).filter(Boolean);
  if (!visible.length) return { where: "0", rank: "0", param: null };
  // Column filter: every word must appear, in the fields this caller can read.
  const match = `{${visible.join(" ")}} : (${words.split(" ").join(" AND ")})`;
  const table = q(ftsTable(model));
  return {
    where: `CAST(${alias}.${q(model.primaryKey)} AS TEXT) IN (SELECT record_id FROM ${table} WHERE ${table} MATCH ?)`,
    rank: `(SELECT rank FROM ${table} WHERE ${table} MATCH ? AND record_id = CAST(${alias}.${q(model.primaryKey)} AS TEXT))`,
    param: match,
  };
}

export function syncAllSearch() {
  for (const m of listModels()) {
    try {
      syncSearch(m);
    } catch (error) {
      console.warn(`[stingray] search index for ${m.name}:`, (error as Error).message);
    }
  }
}
