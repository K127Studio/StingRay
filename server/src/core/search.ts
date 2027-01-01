import { database, exec, getAll, getOne, q, run, transaction } from "../lib/db/index.js";
import { listModels } from "./registry.js";
import { richTextPlain } from "./richtext.js";
import type { ModelDef } from "./types.js";

/**
 * Full-text search. Each model with search on gets a `_sr_fts_<table>` index with one column per chosen
 * field (f0, f1…: rich text as plain text, translations included), so a search only looks at the fields
 * the caller may read: a hidden field must not answer "does it contain X?".
 * The index is derived data: it is rebuilt whenever the field list changes, never migrated.
 */

const ftsTable = (model: ModelDef) => `_sr_fts_${model.table}`;
// "v2": one column per field (v1 had a single body column). A new signature rebuilds the index.
const signature = (model: ModelDef) => JSON.stringify(["v2", ...model.search.fields]);

const ensureMeta = () => exec(database.sql.ddl(`CREATE TABLE IF NOT EXISTS _sr_fts_meta (model TEXT PRIMARY KEY, table_name TEXT NOT NULL, signature TEXT NOT NULL)`));

/** The text of each search field of a row, in model.search.fields order. */
async function documentText(model: ModelDef, row: Record<string, any>): Promise<string[]> {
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
    for (const t of await getAll<{ data: string }>(`SELECT data FROM _sr_translations WHERE model = ? AND record_id = ?`, [model.name, String(row[model.primaryKey])])) {
      const data = JSON.parse(t.data);
      for (const f of model.search.fields) text(f, data[f]);
    }
  }
  return model.search.fields.map((f) => parts.get(f)!.join("\n"));
}

/** Creates, rebuilds or drops the model's index so it matches its search settings. */
export async function syncSearch(model: ModelDef) {
  await ensureMeta();
  const meta = await getOne<{ table_name: string; signature: string }>(`SELECT table_name, signature FROM _sr_fts_meta WHERE model = ?`, [model.name]);
  if (!model.search.enabled) {
    if (meta) {
      await database.search.drop(`_sr_fts_${meta.table_name}`);
      await run(`DELETE FROM _sr_fts_meta WHERE model = ?`, [model.name]);
    }
    return;
  }
  if (meta && meta.signature === signature(model) && meta.table_name === model.table && (await database.tableExists(ftsTable(model)))) return;
  if (meta && meta.table_name !== model.table) await database.search.drop(`_sr_fts_${meta.table_name}`);
  await reindex(model);
}

/** Rows read at a time to fill an index. */
const BATCH = 500;

/** After all the data was replaced: every index is made again. */
export async function reindexAll() {
  await ensureMeta();
  await run(`DELETE FROM _sr_fts_meta`);
  for (const m of listModels()) if (m.search.enabled) await reindex(m);
}

/** Drops and refills the index from every row. */
export async function reindex(model: ModelDef) {
  await ensureMeta();
  const key = q(model.primaryKey);
  await transaction(async () => {
    await database.search.create(ftsTable(model), model.search.fields.length);
    let last: unknown = null;
    for (;;) {
      const rows = await getAll(`SELECT * FROM ${q(model.table)}${last === null ? "" : ` WHERE ${key} > ?`} ORDER BY ${key} LIMIT ${BATCH}`, last === null ? [] : [last]);
      const documents: { id: string; texts: string[] }[] = [];
      for (const row of rows) documents.push({ id: String(row[model.primaryKey]), texts: await documentText(model, row) });
      await database.search.add(ftsTable(model), documents);
      if (rows.length < BATCH) break;
      last = rows[rows.length - 1][model.primaryKey];
    }
    await run(`INSERT INTO _sr_fts_meta (model, table_name, signature) VALUES (?, ?, ?) ON CONFLICT(model) DO UPDATE SET table_name = excluded.table_name, signature = excluded.signature`, [
      model.name,
      model.table,
      signature(model),
    ]);
  });
}

export async function dropSearch(modelName: string) {
  await ensureMeta();
  const meta = await getOne<{ table_name: string }>(`SELECT table_name FROM _sr_fts_meta WHERE model = ?`, [modelName]);
  if (meta) await database.search.drop(`_sr_fts_${meta.table_name}`);
  await run(`DELETE FROM _sr_fts_meta WHERE model = ?`, [modelName]);
}

/** Keeps one record's entry current (called after every write). */
export async function indexRecord(model: ModelDef, id: string | number) {
  if (!model.search.enabled) return;
  const table = ftsTable(model);
  if (!(await database.tableExists(table))) return syncSearch(model);
  // One at a time per record: of two writes close together, the words of the last one must stay.
  await transaction(async () => {
    const row = await getOne(`SELECT * FROM ${q(model.table)} WHERE ${q(model.primaryKey)} = ?${database.sql.lockRow}`, [id]);
    if (row) await database.search.put(table, { id: String(id), texts: await documentText(model, row) });
    else await database.search.remove(table, String(id));
  });
}

export async function unindexRecord(model: ModelDef, id: string | number) {
  if (!model.search.enabled) return;
  const table = ftsTable(model);
  if (await database.tableExists(table)) await database.search.remove(table, String(id));
}

/** What the user typed as words: every one must appear, as a prefix ("stin" finds "stingray"). */
const wordsOf = (input: string): string[] => String(input).match(/[\p{L}\p{N}_]+/gu)?.slice(0, 12) ?? [];

/**
 * WHERE fragment and the rank expression for a search on `alias`, or null for an empty query.
 * `hidden`: fields the caller may not read; their columns are left out of the match.
 */
export function searchClause(model: ModelDef, alias: string, input: string, hidden: string[] = []): { where: string; rank: string; param: string | null } | null {
  const words = wordsOf(input);
  if (!words.length) return null;
  const visible = model.search.fields.flatMap((f, i) => (hidden.includes(f) ? [] : [i]));
  if (!visible.length) return { where: "FALSE", rank: "0", param: null };
  return database.search.match(ftsTable(model), visible, words, `CAST(${alias}.${q(model.primaryKey)} AS TEXT)`);
}

export async function syncAllSearch() {
  for (const m of listModels()) {
    try {
      await syncSearch(m);
    } catch (error) {
      console.warn(`[stingray] search index for ${m.name}:`, (error as Error).message);
    }
  }
}
