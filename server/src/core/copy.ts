import { q, using, type Database } from "../lib/db/index.js";
import type { Column, ColumnInfo } from "../lib/db/types.js";
import { bootstrapAppTables } from "./apps/store.js";
import { bootstrapAutomationTables } from "./automations.js";
import { bootstrapBackupTables } from "./backup.js";
import { bootstrapCollabTables } from "./collab.js";
import { normalizeModel } from "./registry.js";
import { assertNames, createModelTables } from "./schema.js";
import { bootstrapSystemTables } from "./system.js";
import { HttpError, type ModelDef } from "./types.js";

/**
 * Everything from one database to another, whatever the two are: to move to PostgreSQL and back, and for the backups
 * of a PostgreSQL. All of it or nothing. Search and text indexes are left out: they come from the data.
 */

export interface CopyReport {
  tables: number;
  rows: number;
  /** What stays behind, in words for the person who asked. */
  notes: string[];
}

const isDerived = (table: string) => table.startsWith("_sr_fts_");

/** A type of another database as one of the three both have. */
function plainType(declared: string): Column["type"] {
  const t = declared.toUpperCase();
  if (/INT|BOOL/.test(t) && !/INTERVAL|POINT/.test(t)) return "INTEGER";
  if (/REAL|FLOA|DOUB|NUMERIC|DECIMAL/.test(t)) return "REAL";
  return "TEXT";
}
const plainDefault = (value: string | null) => (value !== null && /^('(?:[^']|'')*'|-?\d+(\.\d+)?|CURRENT_(TIMESTAMP|DATE|TIME))$/i.test(value) ? value : null);

/** A table that no model describes, from its columns. */
async function createLike(source: Database, target: Database, table: string, columns: ColumnInfo[], tables: Set<string>) {
  const unique = new Set(await source.uniqueColumns(table));
  const keys = columns.filter((c) => c.key);
  const references = new Map((await source.foreignKeys(table)).filter((k) => k.target && tables.has(k.table)).map((k) => [k.column, k]));
  const made: Column[] = columns.map((c) => {
    const type = plainType(c.type);
    return { name: c.name, type, key: keys.length === 1 && c.key, required: c.required || c.key, unique: unique.has(c.name) && !c.key, default: type === "TEXT" || !/^'/.test(c.default ?? "") ? plainDefault(c.default) : null };
  });
  assertNames([table, ...columns.map((c) => c.name)]);
  await target.exec(target.createTable(table, made));
  if (keys.length > 1) await target.exec(`CREATE UNIQUE INDEX ${q(`${table}.key`)} ON ${q(table)} (${keys.map((c) => q(c.name)).join(", ")})`);
  // After every table is there. SQLite would need the whole table again, for a rule it did not have in this shape.
  return async () => {
    if (target.kind === "sqlite" || !references.size) return;
    const after = made.map((c) => {
      const k = references.get(c.name);
      return k ? { ...c, references: { table: k.table, column: k.target!, onDelete: k.onDelete } } : c;
    });
    for (const sql of (await target.alterTable(table, made, after)).statements) await target.exec(sql);
  };
}

type Models = Map<string, ModelDef>;
const tablesOf = (models: Iterable<ModelDef>) => [...models].flatMap((m) => [m.table, ...m.relations.flatMap((r) => (r.type === "manyToMany" && r.through ? [r.through] : []))]);

/** The tables a Stingray already there works with. */
async function tablesOfStingray(db: Database): Promise<Set<string>> {
  if (!(await db.tableExists("_sr_models"))) return new Set();
  return new Set(tablesOf((await db.getAll<{ definition: string }>(`SELECT definition FROM _sr_models`)).map((r) => normalizeModel(JSON.parse(r.definition)))));
}

/** `replace`: the target is in use; what it holds goes away, except these tables. Otherwise it has to be empty. */
export async function copyDatabase(source: Database, target: Database, options: { replace?: Set<string>; progress?: (table: string, rows: number) => void } = {}): Promise<CopyReport> {
  if (!(await source.tableExists("_sr_models"))) throw new HttpError(400, "This is not a database of Stingray");
  const keep = options.replace ?? new Set<string>();
  const report: CopyReport = { tables: 0, rows: 0, notes: [] };

  await source.snapshot(() =>
    using(target, () =>
      target.transaction(
        async () => {
          const rows = await source.getAll<{ definition: string }>(`SELECT definition FROM _sr_models ORDER BY name`);
          const models: Models = new Map(rows.map((r) => normalizeModel(JSON.parse(r.definition))).map((m) => [m.name, m]));
          const all = await source.tables();
          const tables = all.filter((t) => !t.view && !isDerived(t.name) && !keep.has(t.name)).map((t) => t.name);
          const views = all.filter((t) => t.view).map((t) => t.name);

          // Others may keep their own tables in the same database: those are never touched.
          const ours = await tablesOfStingray(target);
          const inTheWay = (await target.tables()).filter((t) => !keep.has(t.name) && (ours.has(t.name) || t.name.startsWith("_sr_") || tables.includes(t.name)));
          if (inTheWay.length && !options.replace) throw new HttpError(409, `The other database already has the tables ${inTheWay.slice(0, 3).map((t) => t.name).join(", ")}${inTheWay.length > 3 ? "…" : ""}: use an empty one, or another schema`);
          const extras = await target.attached(inTheWay.map((t) => t.name));
          for (const t of inTheWay) await target.exec(`DROP ${t.view ? "VIEW" : "TABLE"} IF EXISTS ${q(t.name)}${target.kind === "postgres" ? " CASCADE" : ""}`);

          await bootstrapSystemTables();
          await bootstrapCollabTables();
          await bootstrapBackupTables();
          await bootstrapAutomationTables();
          await bootstrapAppTables();

          if (views.length) report.notes.push(`Views are not copied: ${views.join(", ")}`);
          // An imported table first: a model may point at one.
          const described = new Set(tablesOf([...models.values()].filter((m) => !m.introspected)));
          const others = tables.filter((t) => !described.has(t) && !t.startsWith("_sr_"));
          const addKeys: (() => Promise<void>)[] = [];
          for (const t of others) addKeys.push(await createLike(source, target, t, await source.columns(t), new Set(tables)));
          if (others.length) report.notes.push(`Tables that Stingray did not make are copied with their columns, keys and data, not with their other indexes and triggers: ${others.join(", ")}`);
          await createModelTables(models);
          for (const add of addKeys) await add();

          await target.withoutKeys(async () => {
            for (const table of tables) {
              const from = await source.columns(table);
              const has = new Set((await target.columns(table)).map((c) => c.name));
              if (!has.size) await createLike(source, target, table, from, new Set());
              // A column that an old version left behind.
              else for (const c of from) if (!has.has(c.name)) await target.addColumn(table, c.name, plainType(c.type));
              // The roles that every new database gets.
              await target.run(`DELETE FROM ${q(table)}`);
              const names = from.map((c) => c.name);
              let copied = 0;
              for await (const batch of source.batches(table, names)) {
                try {
                  await target.load(table, names, batch);
                } catch (error) {
                  throw new HttpError(409, `Table ${table}: ${(error as Error).message}`);
                }
                options.progress?.(table, (copied += batch.length));
              }
              const count = async (db: Database) => (await db.getOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${q(table)}`))!.n;
              const [before, after] = [await count(source), await count(target)];
              if (before !== after) throw new HttpError(500, `Table ${table}: ${before} rows here, ${after} there. Nothing was changed`);
              report.tables++;
              report.rows += after;
            }
          });

          for (const extra of extras) {
            await target.transaction(() => target.exec(extra.sql)).catch((error) => report.notes.push(`${extra.name} could not be put back: ${(error as Error).message}`));
          }

          for (const [table, last] of await source.counters()) {
            if (!tables.includes(table)) continue;
            const key = (await target.columns(table)).find((c) => c.key);
            if (key && plainType(key.type) === "INTEGER") await target.setCounter(table, key.name, last);
          }
        },
        { rebuild: true },
      ),
    ),
  ).catch((error) => {
    if (error instanceof HttpError) throw error;
    const refused = target.violation(error);
    throw refused ? new HttpError(409, `The copy was stopped, nothing was changed: ${refused.message}`) : error;
  });
  return report;
}
