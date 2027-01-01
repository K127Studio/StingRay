import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import { database, exec, getAll, insert, now, q, run, transaction } from "../lib/db/index.js";
import type { Column } from "../lib/db/types.js";
import {
  emitSchemaChange,
  getModel,
  hasModel,
  indexableColumns,
  isNullable,
  listComponents,
  listModels,
  oneAtATime,
  normalizeModel,
  storeComponent,
  storeModel,
  unstoreComponent,
  unstoreModel,
} from "./registry.js";
import { HttpError, IDENT, type ComponentDef, type FieldDef, type ModelDef, type RelationDef } from "./types.js";
import { dropSearch, syncSearch } from "./search.js";
import { syncTextIndexes } from "./textindex.js";

/* ----------------------------------------------------------------- DDL */

function sqlType(f: FieldDef): Column["type"] {
  switch (f.type) {
    case "integer":
    case "boolean":
    case "media":
      return "INTEGER";
    case "float":
      return "REAL";
    default:
      return "TEXT";
  }
}

const quoted = (text: string) => `'${text.replace(/'/g, "''")}'`;

function literal(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string" && value.startsWith("$")) return null; // app-level defaults ($now, $uuid)
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return String(value);
  return quoted(typeof value === "object" ? JSON.stringify(value) : String(value));
}

function fieldColumn(f: FieldDef): Column {
  const name = q(f.name);
  const allowed = f.type === "enum" && f.enumValues?.length ? f.enumValues.map(quoted) : f.type === "boolean" ? ["0", "1"] : null;
  return {
    name: f.name,
    type: sqlType(f),
    // A conditional field may stay empty while its condition is false: required is checked by the app.
    // So is a password: rolling back a deleted record brings it back without one.
    required: !!f.required && !f.condition && f.type !== "password",
    unique: f.unique,
    default: literal(f.default),
    check: allowed ? `${name} IS NULL OR ${name} IN (${allowed.join(", ")})` : undefined,
    references: f.type === "media" ? { table: "_sr_media", column: "id", onDelete: "SET NULL" } : undefined,
  };
}

function targetOf(name: string, pending?: Map<string, ModelDef>) {
  return pending?.get(name) ?? (hasModel(name) ? getModel(name) : undefined);
}

/** PostgreSQL cuts names after 63 bytes: a column would come back with another one. */
export function assertNames(names: string[]) {
  const long = names.find((name) => database.sql.name(name) !== name);
  if (long) throw new HttpError(400, `The name "${long}" is too long for this database (63 bytes at most)`);
}

/** The columns of a model's table, in order. */
export function columnsOf(model: ModelDef, pending?: Map<string, ModelDef>): Column[] {
  const cols = new Map<string, Column>();
  const add = (c: Column) => void cols.set(c.name, c);
  add({ name: model.primaryKey, type: model.primaryKeyType === "TEXT" ? "TEXT" : "INTEGER", key: true });
  for (const f of model.fields) if (f.type !== "virtual") add(fieldColumn(f));
  for (const r of model.relations) {
    if (r.type === "belongsTo") {
      const target = targetOf(r.target!, pending);
      if (!target) throw new HttpError(400, `Relation "${r.name}" targets unknown model "${r.target}"`);
      add({
        name: r.foreignKey!,
        type: target.primaryKeyType ?? "INTEGER",
        required: r.required,
        unique: r.unique,
        references: { table: target.table, column: target.primaryKey, onDelete: r.onDelete ?? (r.required ? "CASCADE" : "SET NULL") },
      });
    }
    if (r.type === "morphTo") for (const part of ["type", "id"]) add({ name: `${r.name}_${part}`, type: "TEXT" });
  }
  if (model.timestamps) for (const name of ["created_at", "updated_at"]) add({ name, type: "TEXT" });
  if (model.softDelete) add({ name: "deleted_at", type: "TEXT" });
  if (model.drafts) {
    // Existing rows count as published when drafts are turned on; new records start as drafts (set by the app).
    add({ name: "_status", type: "TEXT", required: true, default: "'published'", check: `"_status" IN ('draft', 'in_review', 'published')` });
    for (const name of ["_published_at", "_publish_at", "_draft"]) add({ name, type: "TEXT" });
  }
  assertNames([model.table, ...cols.keys()]);
  return [...cols.values()];
}

function indexSql(model: ModelDef): string[] {
  const out: string[] = [];
  for (const r of model.relations) {
    if (r.type === "belongsTo") out.push(`CREATE INDEX IF NOT EXISTS ${q(`idx_${model.table}_${r.foreignKey}`)} ON ${q(model.table)}(${q(r.foreignKey!)})`);
    if (r.type === "morphTo") out.push(`CREATE INDEX IF NOT EXISTS ${q(`idx_${model.table}_${r.name}_morph`)} ON ${q(model.table)}(${q(`${r.name}_type`)}, ${q(`${r.name}_id`)})`);
  }
  if (model.softDelete) out.push(`CREATE INDEX IF NOT EXISTS ${q(`idx_${model.table}_deleted_at`)} ON ${q(model.table)}("deleted_at")`);
  if (model.drafts) out.push(`CREATE INDEX IF NOT EXISTS ${q(`idx_${model.table}_status`)} ON ${q(model.table)}("_status", "_publish_at")`);
  return out;
}

/**
 * The indexes chosen in the schema (fields, model.indexes) or that follow from it (the default order), by name.
 * "ix." and "ux." mark them as ours to drop: a name with a dot is never one of a table or a field, nor one an extension
 * would make by accident.
 */
function chosenIndexes(model: ModelDef): Map<string, string> {
  const out = new Map<string, string>();
  if (model.introspected) return out;
  const add = (fields: string[], unique = false) => {
    const name = [unique ? "ux" : "ix", model.table, ...fields].join(".");
    // Pages always sort by the key last.
    const key = unique || fields.includes(model.primaryKey) ? null : { name: model.primaryKey, text: model.primaryKeyType === "TEXT" };
    const columns = database.sql.indexColumns(fields.map((f) => ({ name: f, nullable: isNullable(model, f) })), key);
    out.set(name, `CREATE ${unique ? "UNIQUE " : ""}INDEX ${q(name)} ON ${q(model.table)} (${columns})`);
  };
  const hasOwn = (name: string) => name === model.primaryKey || model.fields.some((f) => f.name === name && f.unique);
  for (const f of model.fields) if (f.index && !f.unique) add([f.name]);
  for (const i of model.indexes ?? []) add(i.fields, i.unique);
  const sorted = model.pagination?.defaultOrder?.field;
  if (sorted && !hasOwn(sorted) && indexableColumns(model).includes(sorted)) add([sorted]);
  return out;
}

function joinTableSql(model: ModelDef, r: RelationDef, pending?: Map<string, ModelDef>): string | null {
  if (r.type !== "manyToMany") return null;
  const target = targetOf(r.target!, pending);
  if (!target) throw new HttpError(400, `Relation "${r.name}" targets unknown model "${r.target}"`);
  assertNames([r.through!, r.foreignKey!, r.otherKey!]);
  return database.sql.ddl(`CREATE TABLE IF NOT EXISTS ${q(r.through!)} (
  ${q(r.foreignKey!)} ${model.primaryKeyType ?? "INTEGER"} NOT NULL REFERENCES ${q(model.table)}(${q(model.primaryKey)}) ON DELETE CASCADE,
  ${q(r.otherKey!)} ${target.primaryKeyType ?? "INTEGER"} NOT NULL REFERENCES ${q(target.table)}(${q(target.primaryKey)}) ON DELETE CASCADE,
  PRIMARY KEY (${q(r.foreignKey!)}, ${q(r.otherKey!)})
)`);
}

export const tableExists = (table: string) => database.tableExists(table);

/* ----------------------------------------------------------------- planning */

export interface Plan {
  statements: string[];
  /** Run with foreign keys off (table rebuilds). */
  rebuild: boolean;
}

/** A table whose keys to others could not all be made with it. */
interface Late {
  table: string;
  before: Column[];
  after: Column[];
}

/** Two models may point at each other: where a key needs its table to exist, the first of the two gets it afterwards. */
async function withKeysThatCan(table: string, after: Column[]): Promise<{ columns: Column[]; late?: Late }> {
  if (database.sql.keysFirst) return { columns: after };
  const before: Column[] = [];
  for (const c of after) before.push(c.references && c.references.table !== table && !(await tableExists(c.references.table)) ? { ...c, references: undefined } : c);
  return before.some((c, i) => c !== after[i]) ? { columns: before, late: { table, before, after } } : { columns: after };
}
async function addLateKeys(late: Late[]) {
  for (const l of late) for (const sql of (await database.alterTable(l.table, l.before, l.after)).statements) await exec(sql);
}

/** The tables of models, in a database that has none of them. */
export async function createModelTables(models: Map<string, ModelDef>) {
  const late: Late[] = [];
  const made = [...models.values()].filter((m) => !m.introspected);
  for (const m of made) {
    const table = await withKeysThatCan(m.table, columnsOf(m, models));
    if (table.late) late.push(table.late);
    await exec(database.createTable(m.table, table.columns));
  }
  for (const m of made) for (const sql of [...indexSql(m), ...m.relations.map((r) => joinTableSql(m, r, models))]) if (sql) await exec(sql);
  await addLateKeys(late);
}

export async function planModel(next: ModelDef, opts: { renames?: Record<string, string>; pending?: Map<string, ModelDef>; late?: Late[] } = {}): Promise<Plan> {
  const statements: string[] = [];
  let rebuild = false;
  let renamed = false;
  const prev = hasModel(next.name) ? getModel(next.name) : undefined;

  for (const f of next.fields) {
    const before = prev?.fields.find((p) => (opts.renames?.[p.name] ?? p.name) === f.name);
    if (before && before.type !== f.type && (before.type === "password" || f.type === "password"))
      throw new HttpError(400, `Field "${f.name}": a password cannot change type, nor another field become one. Remove it and add a new one`);
  }

  if (prev && prev.table !== next.table && (await tableExists(prev.table))) {
    statements.push(`ALTER TABLE ${q(prev.table)} RENAME TO ${q(next.table)}`);
  }

  if (!prev || !(await tableExists(prev.table))) {
    if (await tableExists(next.table)) throw new HttpError(409, `Table "${next.table}" already exists: use introspection to import it`);
    const { columns, late } = await withKeysThatCan(next.table, columnsOf(next, opts.pending));
    if (late) opts.late?.push(late);
    statements.push(database.createTable(next.table, columns));
  } else {
    // Renames first, so data follows the column.
    const renames = Object.entries(opts.renames ?? {}).filter(([from, to]) => from !== to && IDENT.test(from) && IDENT.test(to));
    renamed = prev.table !== next.table || renames.length > 0;
    for (const [from, to] of renames) statements.push(`ALTER TABLE ${q(next.table)} RENAME COLUMN ${q(from)} TO ${q(to)}`);
    const renamedPrev: ModelDef = {
      ...prev,
      fields: prev.fields.map((f) => ({ ...f, name: opts.renames?.[f.name] ?? f.name })),
    };
    const change = await database.alterTable(next.table, columnsOf(renamedPrev, opts.pending), columnsOf(next, opts.pending));
    statements.push(...change.statements);
    rebuild = change.rebuild;
  }
  statements.push(...indexSql(next));
  // The chosen indexes: a rebuild drops them all with the old table; after a rename their names no longer say what they are on.
  const wanted = new Map([...chosenIndexes(next)].map(([name, sql]) => [database.sql.name(name), sql]));
  const present = new Set(prev && !rebuild ? (await database.indexes(prev.table)).filter((name) => /^[iu]x\./.test(name)) : []);
  for (const name of present) if (renamed || !wanted.has(name)) statements.push(`DROP INDEX IF EXISTS ${q(name)}`);
  for (const [name, sql] of wanted) if (renamed || !present.has(name)) statements.push(sql);
  for (const r of next.relations) {
    const sql = joinTableSql(next, r, opts.pending);
    if (sql) statements.push(sql);
  }
  return { statements, rebuild };
}

async function execute(plan: Plan) {
  try {
    await transaction(async () => {
      for (const sql of plan.statements) await exec(sql);
    }, { rebuild: plan.rebuild });
  } catch (error) {
    if ((error as any).broken) throw new HttpError(409, (error as Error).message, (error as any).broken);
    const refused = database.violation(error);
    if (refused?.kind === "unique") throw new HttpError(409, `Some records have the same values, so they cannot be unique yet. ${refused.message}`);
    throw error;
  }
}

/** Join tables are found from one side by their key; from the other ("articles of a tag") they need an index. */
async function indexJoinTables() {
  const untouched = new Set(listModels().filter((m) => m.introspected).map((m) => m.table));
  for (const m of listModels())
    for (const r of m.relations) {
      if (r.type !== "manyToMany" || untouched.has(r.through!) || !(await tableExists(r.through!))) continue;
      if (!(await database.startsIndex(r.through!, r.otherKey!))) await exec(`CREATE INDEX IF NOT EXISTS ${q(`idx_${r.through}_${r.otherKey}`)} ON ${q(r.through!)}(${q(r.otherKey!)})`);
    }
}

/** How the values are spread, which the database needs to choose among several indexes. `everything`: also the tables that have not changed much. */
export async function refreshStatistics(everything = false) {
  try {
    await database.optimize(everything);
  } catch (error) {
    console.warn("[stingray] index statistics:", (error as Error).message);
  }
}

/** At the start and after a restore: the indexes that an earlier version did not make. */
export async function ensureIndexes() {
  for (const m of listModels()) {
    if (m.introspected || !(await tableExists(m.table))) continue;
    const present = new Set(await database.indexes(m.table));
    for (const [name, sql] of chosenIndexes(m)) {
      if (present.has(database.sql.name(name))) continue;
      try {
        await exec(sql);
      } catch (error) {
        console.warn(`[stingray] index of ${m.name}:`, (error as Error).message);
      }
    }
  }
  await indexJoinTables();
  await syncTextIndexes();
  await refreshStatistics(true);
}

/* ----------------------------------------------------------------- migrations */

export function exportSchema() {
  return {
    $schema: "https://stingray.dev/schema/v1.json",
    version: 1,
    exportedAt: now(),
    env: config.env,
    models: listModels(),
    components: listComponents(),
  };
}

async function recordMigration(name: string, statements: string[]) {
  const sql = statements.map((s) => s.trim().replace(/;?$/, ";")).join("\n\n");
  const schema = exportSchema();
  const id = await insert(`INSERT INTO _sr_migrations (name, env, sql, schema, applied_at) VALUES (?, ?, ?, ?, ?)`, [
    name,
    config.env,
    sql,
    schema,
    now(),
  ]);
  try {
    mkdirSync(config.migrationsDir, { recursive: true });
    const base = join(config.migrationsDir, `${String(id).padStart(5, "0")}_${name}`);
    writeFileSync(`${base}.sql`, `-- Stingray migration ${id}: ${name} (${config.env})\n\n${sql}\n`);
    writeFileSync(`${base}.json`, JSON.stringify({ id, name, statements, schema }, null, 2));
    writeFileSync(join(config.migrationsDir, "stingray.schema.json"), JSON.stringify(schema, null, 2));
  } catch (error) {
    console.warn("[stingray] could not write migration files:", (error as Error).message);
  }
  return id;
}

const stamp = () => new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);

/* ----------------------------------------------------------------- public operations */

/** A computed field is SQL: it must not read a password of another model either. */
function guardPasswords(next: ModelDef[]) {
  const all = new Map([...listModels(), ...next].map((m) => [m.name, m]));
  const secret = new Set([...all.values()].flatMap((m) => m.fields.filter((f) => f.type === "password").map((f) => f.name.toLowerCase())));
  if (!secret.size) return;
  for (const m of all.values())
    for (const f of m.fields) {
      const words: string[] = f.type === "virtual" ? (f.expression?.toLowerCase().match(/\w+/g) ?? []) : [];
      if (words.includes("select") && words.some((w) => secret.has(w))) throw new HttpError(400, `Virtual field "${m.name}.${f.name}" cannot read a password field`);
    }
}

export const saveModel = oneAtATime(async function saveModel(input: Partial<ModelDef> & { name: string }, opts: { renames?: Record<string, string>; inverse?: boolean } = {}) {
  const next = normalizeModel(input);
  guardPasswords([next]);
  const prev = hasModel(next.name) ? getModel(next.name) : undefined;

  if (next.introspected && !prev) throw new HttpError(400, "To use a table that already exists, import it with introspection");
  if (next.introspected || prev?.introspected) {
    // Introspected tables are never altered: only API settings change.
    const merged = normalizeModel({ ...prev!, ...next, fields: prev?.fields ?? next.fields, introspected: true, table: prev?.table ?? next.table });
    merged.relations = next.relations.filter((r) => r.type !== "belongsTo" || prev?.relations.some((p) => p.name === r.name));
    await storeModel(merged);
    await syncSearch(merged);
    await emitSchemaChange();
    return { model: merged, migration: null };
  }

  for (const r of next.relations) {
    if (r.target && r.target !== next.name && !hasModel(r.target)) throw new HttpError(400, `Unknown target model: ${r.target}`);
    if (r.type === "morphTo") for (const t of r.morphTypes ?? []) if (!hasModel(t)) throw new HttpError(400, `Unknown morph type: ${t}`);
  }
  for (const f of next.fields) if (f.type === "component") listComponents().find((c) => c.name === f.component) ?? (() => { throw new HttpError(400, `Unknown component: ${f.component}`); })();

  const pending = new Map([[next.name, next]]);
  const plan = await planModel(next, { renames: opts.renames, pending });
  // An existing model always replans idempotent DDL (indexes, join tables): record a migration only when
  // something really changes, so API-only edits (pagination, cache, realtime) don't pile up empty migrations.
  // Checked before execute(), while a new join table does not exist yet.
  const ddl: string[] = [];
  for (const sql of plan.statements) {
    const created = /^CREATE TABLE IF NOT EXISTS "([^"]+)"/.exec(sql)?.[1];
    if (!prev || (!sql.startsWith("CREATE INDEX IF NOT EXISTS") && !(created && (await tableExists(created))))) ddl.push(sql);
  }
  await execute(plan);
  await storeModel(next);
  await syncSearch(next);
  await syncTextIndexes();

  // Optional inverse relations on targets (hasMany for belongsTo, manyToMany mirrored).
  if (opts.inverse) {
    for (const r of next.relations) {
      if (!prev?.relations.some((p) => p.name === r.name) && r.target && r.target !== next.name) await addInverse(next, r);
    }
  }
  await indexJoinTables();
  if (ddl.some((s) => /^CREATE (UNIQUE )?INDEX/.test(s))) await refreshStatistics(true);
  const id = ddl.length ? await recordMigration(`${stamp()}_${prev ? "alter" : "create"}_${next.name}`, plan.statements) : null;
  await emitSchemaChange();
  return { model: next, migration: id };
});

async function addInverse(model: ModelDef, r: RelationDef) {
  const target = getModel(r.target!);
  if (target.introspected) return;
  let inverse: RelationDef | null = null;
  if (r.type === "belongsTo") inverse = { name: `${model.name}${r.unique ? "" : "_list"}`, type: r.unique ? "hasOne" : "hasMany", target: model.name, foreignKey: r.foreignKey };
  if (r.type === "manyToMany") inverse = { name: model.name, type: "manyToMany", target: model.name, through: r.through, foreignKey: r.otherKey, otherKey: r.foreignKey };
  if (!inverse || target.relations.some((x) => x.name === inverse!.name || target.fields.some((f) => f.name === inverse!.name))) return;
  const updated = normalizeModel({ ...target, relations: [...target.relations, inverse] });
  await storeModel(updated);
}

export const deleteModel = oneAtATime(async function deleteModel(name: string, opts: { dropTable?: boolean } = {}) {
  const model = getModel(name);
  for (const other of listModels()) {
    if (other.name === name) continue;
    if (other.relations.some((r) => r.target === name && (r.type === "belongsTo" || r.type === "manyToMany")))
      throw new HttpError(409, `Model "${other.name}" still has relations to "${name}"`);
  }
  const statements: string[] = [];
  if (!model.introspected && opts.dropTable !== false) {
    for (const r of model.relations) if (r.type === "manyToMany" && await tableExists(r.through!)) statements.push(`DROP TABLE IF EXISTS ${q(r.through!)}`);
    statements.push(`DROP TABLE IF EXISTS ${q(model.table)}`);
    await execute({ statements, rebuild: false });
  }
  // Drop inverse relations that point to the removed model.
  for (const other of listModels()) {
    if (other.relations.some((r) => r.target === name)) await storeModel({ ...other, relations: other.relations.filter((r) => r.target !== name) });
  }
  await unstoreModel(name);
  await dropSearch(name);
  await syncTextIndexes();
  await run(`DELETE FROM _sr_translations WHERE model = ?`, [name]);
  await run(`DELETE FROM _sr_app_notes WHERE model = ?`, [name]);
  // Collaboration rows (the tables exist once the server has started at least once).
  for (const t of ["_sr_comments", "_sr_locks"]) if (await tableExists(t)) await run(`DELETE FROM ${t} WHERE model = ?`, [name]);
  if (statements.length) await recordMigration(`${stamp()}_drop_${name}`, statements);
  await emitSchemaChange();
});

function checkComponent(def: ComponentDef) {
  if (def.fields?.some((f) => f.type === "password")) throw new HttpError(400, "A component is stored as JSON and always readable: put the password field on the model");
}

export const saveComponent = oneAtATime(async function saveComponent(input: ComponentDef) {
  if (!IDENT.test(input.name)) throw new HttpError(400, `Invalid component name: ${input.name}`);
  const def: ComponentDef = { name: input.name, description: input.description, fields: input.fields ?? [] };
  for (const f of def.fields) if (!IDENT.test(f.name)) throw new HttpError(400, `Invalid field name: ${f.name}`);
  checkComponent(def);
  await storeComponent(def);
  await recordMigration(`${stamp()}_component_${def.name}`, [`-- component ${def.name} (stored as JSON, no DDL)`]);
  await emitSchemaChange();
  return def;
});

export const deleteComponent = oneAtATime(async function deleteComponent(name: string) {
  const users = listModels().filter((m) => m.fields.some((f) => f.type === "component" && f.component === name));
  if (users.length) throw new HttpError(409, `Component used by: ${users.map((m) => m.name).join(", ")}`);
  await unstoreComponent(name);
  await emitSchemaChange();
});

/** Schema-as-code: apply a declarative schema (from another environment) to this database. */
export const applySchema = oneAtATime(async function applySchema(schema: { models: ModelDef[]; components?: ComponentDef[] }, opts: { dryRun?: boolean } = {}) {
  const report: { model: string; statements: string[] }[] = [];
  for (const c of schema.components ?? []) {
    checkComponent(c);
    if (!opts.dryRun) await storeComponent(c);
  }
  // Models without relations first, then the rest, so targets exist.
  const pendingModels = new Map(schema.models.map((m) => [m.name, normalizeModel(m)]));
  guardPasswords([...pendingModels.values()]);
  const ordered = [...pendingModels.values()].sort((a, b) => a.relations.length - b.relations.length);
  const done = new Set<string>();
  const late: Late[] = [];
  const visit = async (m: ModelDef, stack = new Set<string>()) => {
    if (done.has(m.name) || stack.has(m.name)) return;
    stack.add(m.name);
    for (const r of m.relations) if (r.type === "belongsTo" && r.target && pendingModels.has(r.target)) await visit(pendingModels.get(r.target)!, stack);
    done.add(m.name);
    if (m.introspected) return;
    const plan = await planModel(m, { pending: pendingModels, late });
    const changed = plan.statements.filter((s) => !s.startsWith("CREATE INDEX IF NOT EXISTS") && !s.startsWith("CREATE TABLE IF NOT EXISTS"));
    report.push({ model: m.name, statements: plan.statements });
    if (!opts.dryRun) {
      // Join tables may target models created later: retry them after.
      await execute({ statements: plan.statements.filter((s) => !s.startsWith("CREATE TABLE IF NOT EXISTS")), rebuild: plan.rebuild });
      await storeModel(m);
      await syncSearch(m);
      await syncTextIndexes();
      if (changed.length) await recordMigration(`${stamp()}_sync_${m.name}`, plan.statements);
    }
  };
  for (const m of ordered) await visit(m);
  if (!opts.dryRun) {
    await addLateKeys(late);
    for (const m of pendingModels.values()) for (const r of m.relations) {
      const sql = joinTableSql(m, r, pendingModels);
      if (sql) await exec(sql);
    }
    await indexJoinTables();
    await refreshStatistics(true);
    await emitSchemaChange();
  }
  return report;
});

export async function listMigrations() {
  return await getAll(`SELECT id, name, env, sql, applied_at FROM _sr_migrations ORDER BY id DESC`);
}
