import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import { all, db, get, q, run, now } from "./db.js";
import {
  emitSchemaChange,
  getModel,
  hasModel,
  listComponents,
  listModels,
  normalizeModel,
  storeComponent,
  storeModel,
  unstoreComponent,
  unstoreModel,
} from "./registry.js";
import { HttpError, IDENT, type ComponentDef, type FieldDef, type ModelDef, type RelationDef } from "./types.js";
import { dropSearch, syncSearch } from "./search.js";

/* ----------------------------------------------------------------- DDL */

function sqlType(f: FieldDef) {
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

function literal(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string" && value.startsWith("$")) return null; // app-level defaults ($now, $uuid)
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return String(value);
  if (typeof value === "object") return `'${JSON.stringify(value).replace(/'/g, "''")}'`;
  return `'${String(value).replace(/'/g, "''")}'`;
}

function fieldColumn(f: FieldDef): string {
  let sql = `${q(f.name)} ${sqlType(f)}`;
  const def = literal(f.default);
  // A conditional field may stay empty while its condition is false: required is checked by the app.
  // So is a password: rolling back a deleted record brings it back without one.
  if (f.required && !f.condition && f.type !== "password") sql += " NOT NULL";
  if (f.unique) sql += " UNIQUE";
  if (def !== null) sql += ` DEFAULT ${def}`;
  if (f.type === "enum" && f.enumValues?.length) {
    sql += ` CHECK (${q(f.name)} IS NULL OR ${q(f.name)} IN (${f.enumValues.map((v) => `'${v.replace(/'/g, "''")}'`).join(", ")}))`;
  }
  if (f.type === "boolean") sql += ` CHECK (${q(f.name)} IS NULL OR ${q(f.name)} IN (0, 1))`;
  if (f.type === "media") sql += ` REFERENCES _sr_media(id) ON DELETE SET NULL`;
  return sql;
}

function targetOf(name: string, pending?: Map<string, ModelDef>) {
  return pending?.get(name) ?? (hasModel(name) ? getModel(name) : undefined);
}

/** Map of column name to column SQL, in table order. */
export function columnMap(model: ModelDef, pending?: Map<string, ModelDef>): Map<string, string> {
  const cols = new Map<string, string>();
  cols.set(
    model.primaryKey,
    model.primaryKeyType === "TEXT" ? `${q(model.primaryKey)} TEXT PRIMARY KEY` : `${q(model.primaryKey)} INTEGER PRIMARY KEY AUTOINCREMENT`,
  );
  for (const f of model.fields) if (f.type !== "virtual") cols.set(f.name, fieldColumn(f));
  for (const r of model.relations) {
    if (r.type === "belongsTo") {
      const target = targetOf(r.target!, pending);
      if (!target) throw new HttpError(400, `Relation "${r.name}" targets unknown model "${r.target}"`);
      let sql = `${q(r.foreignKey!)} ${target.primaryKeyType ?? "INTEGER"}`;
      if (r.required) sql += " NOT NULL";
      if (r.unique) sql += " UNIQUE";
      sql += ` REFERENCES ${q(target.table)}(${q(target.primaryKey)}) ON DELETE ${r.onDelete ?? (r.required ? "CASCADE" : "SET NULL")}`;
      cols.set(r.foreignKey!, sql);
    }
    if (r.type === "morphTo") {
      cols.set(`${r.name}_type`, `${q(`${r.name}_type`)} TEXT`);
      cols.set(`${r.name}_id`, `${q(`${r.name}_id`)} TEXT`);
    }
  }
  if (model.timestamps) {
    cols.set("created_at", `"created_at" TEXT`);
    cols.set("updated_at", `"updated_at" TEXT`);
  }
  if (model.softDelete) cols.set("deleted_at", `"deleted_at" TEXT`);
  if (model.drafts) {
    // Existing rows count as published when drafts are turned on; new records start as drafts (set by the app).
    cols.set("_status", `"_status" TEXT NOT NULL DEFAULT 'published' CHECK ("_status" IN ('draft', 'in_review', 'published'))`);
    cols.set("_published_at", `"_published_at" TEXT`);
    cols.set("_publish_at", `"_publish_at" TEXT`);
    cols.set("_draft", `"_draft" TEXT`);
  }
  return cols;
}

function createTableSql(model: ModelDef, table = model.table, pending?: Map<string, ModelDef>) {
  return `CREATE TABLE ${q(table)} (\n  ${[...columnMap(model, pending).values()].join(",\n  ")}\n)`;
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

function joinTableSql(model: ModelDef, r: RelationDef, pending?: Map<string, ModelDef>): string | null {
  if (r.type !== "manyToMany") return null;
  const target = targetOf(r.target!, pending);
  if (!target) throw new HttpError(400, `Relation "${r.name}" targets unknown model "${r.target}"`);
  return `CREATE TABLE IF NOT EXISTS ${q(r.through!)} (
  ${q(r.foreignKey!)} ${model.primaryKeyType ?? "INTEGER"} NOT NULL REFERENCES ${q(model.table)}(${q(model.primaryKey)}) ON DELETE CASCADE,
  ${q(r.otherKey!)} ${target.primaryKeyType ?? "INTEGER"} NOT NULL REFERENCES ${q(target.table)}(${q(target.primaryKey)}) ON DELETE CASCADE,
  PRIMARY KEY (${q(r.foreignKey!)}, ${q(r.otherKey!)})
)`;
}

export const tableExists = (table: string) => !!get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, [table]);

/* ----------------------------------------------------------------- planning */

export interface Plan {
  statements: string[];
  /** Run with foreign keys off (table rebuilds). */
  rebuild: boolean;
}

function isAddable(sql: string) {
  if (/PRIMARY KEY|UNIQUE/i.test(sql)) return false;
  if (/NOT NULL/i.test(sql) && !/DEFAULT/i.test(sql)) return false;
  if (/REFERENCES/i.test(sql) && /DEFAULT/i.test(sql)) return false;
  return true;
}

export function planModel(next: ModelDef, opts: { renames?: Record<string, string>; pending?: Map<string, ModelDef> } = {}): Plan {
  const statements: string[] = [];
  let rebuild = false;
  const prev = hasModel(next.name) ? getModel(next.name) : undefined;

  for (const f of next.fields) {
    const before = prev?.fields.find((p) => (opts.renames?.[p.name] ?? p.name) === f.name);
    if (before && before.type !== f.type && (before.type === "password" || f.type === "password"))
      throw new HttpError(400, `Field "${f.name}": a password cannot change type, nor another field become one. Remove it and add a new one`);
  }

  if (prev && prev.table !== next.table && tableExists(prev.table)) {
    statements.push(`ALTER TABLE ${q(prev.table)} RENAME TO ${q(next.table)}`);
  }

  if (!prev || !tableExists(prev.table)) {
    if (tableExists(next.table)) throw new HttpError(409, `Table "${next.table}" already exists: use introspection to import it`);
    statements.push(createTableSql(next, next.table, opts.pending));
  } else {
    // Renames first, so data follows the column.
    const renames = Object.entries(opts.renames ?? {}).filter(([from, to]) => from !== to && IDENT.test(from) && IDENT.test(to));
    for (const [from, to] of renames) statements.push(`ALTER TABLE ${q(next.table)} RENAME COLUMN ${q(from)} TO ${q(to)}`);
    const renamedPrev: ModelDef = {
      ...prev,
      fields: prev.fields.map((f) => ({ ...f, name: opts.renames?.[f.name] ?? f.name })),
    };
    const before = columnMap(renamedPrev, opts.pending);
    const after = columnMap(next, opts.pending);
    const removed = [...before.keys()].filter((c) => !after.has(c));
    const changed = [...after.keys()].filter((c) => before.has(c) && before.get(c) !== after.get(c));
    const added = [...after.keys()].filter((c) => !before.has(c));

    if (removed.length || changed.length || added.some((c) => !isAddable(after.get(c)!))) {
      rebuild = true;
      const tmp = `__sr_new_${next.table}`;
      const common = [...after.keys()].filter((c) => before.has(c)).map(q).join(", ");
      statements.push(createTableSql(next, tmp, opts.pending));
      if (common) statements.push(`INSERT INTO ${q(tmp)} (${common}) SELECT ${common} FROM ${q(next.table)}`);
      statements.push(`DROP TABLE ${q(next.table)}`);
      statements.push(`ALTER TABLE ${q(tmp)} RENAME TO ${q(next.table)}`);
    } else {
      for (const c of added) statements.push(`ALTER TABLE ${q(next.table)} ADD COLUMN ${after.get(c)}`);
    }
  }
  statements.push(...indexSql(next));
  for (const r of next.relations) {
    const sql = joinTableSql(next, r, opts.pending);
    if (sql) statements.push(sql);
  }
  return { statements, rebuild };
}

function execute(plan: Plan) {
  if (plan.rebuild) db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const sql of plan.statements) db.exec(sql);
      if (plan.rebuild) {
        const violations = all(`PRAGMA foreign_key_check`);
        if (violations.length) throw new HttpError(409, "The change would break foreign keys", violations.slice(0, 10));
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    if (plan.rebuild) db.exec("PRAGMA foreign_keys = ON");
  }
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

function recordMigration(name: string, statements: string[]) {
  const sql = statements.map((s) => s.trim().replace(/;?$/, ";")).join("\n\n");
  const schema = exportSchema();
  const res = run(`INSERT INTO _sr_migrations (name, env, sql, schema, applied_at) VALUES (?, ?, ?, ?, ?)`, [
    name,
    config.env,
    sql,
    schema,
    now(),
  ]);
  const id = Number(res.lastInsertRowid);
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

export function saveModel(input: Partial<ModelDef> & { name: string }, opts: { renames?: Record<string, string>; inverse?: boolean } = {}) {
  const next = normalizeModel(input);
  guardPasswords([next]);
  const prev = hasModel(next.name) ? getModel(next.name) : undefined;

  if (next.introspected && !prev) throw new HttpError(400, "To use a table that already exists, import it with introspection");
  if (next.introspected || prev?.introspected) {
    // Introspected tables are never altered: only API settings change.
    const merged = normalizeModel({ ...prev!, ...next, fields: prev?.fields ?? next.fields, introspected: true, table: prev?.table ?? next.table });
    merged.relations = next.relations.filter((r) => r.type !== "belongsTo" || prev?.relations.some((p) => p.name === r.name));
    storeModel(merged);
    syncSearch(merged);
    emitSchemaChange();
    return { model: merged, migration: null };
  }

  for (const r of next.relations) {
    if (r.target && r.target !== next.name && !hasModel(r.target)) throw new HttpError(400, `Unknown target model: ${r.target}`);
    if (r.type === "morphTo") for (const t of r.morphTypes ?? []) if (!hasModel(t)) throw new HttpError(400, `Unknown morph type: ${t}`);
  }
  for (const f of next.fields) if (f.type === "component") listComponents().find((c) => c.name === f.component) ?? (() => { throw new HttpError(400, `Unknown component: ${f.component}`); })();

  const pending = new Map([[next.name, next]]);
  const plan = planModel(next, { renames: opts.renames, pending });
  // An existing model always replans idempotent DDL (indexes, join tables): record a migration only when
  // something really changes, so API-only edits (pagination, cache, realtime) don't pile up empty migrations.
  // Checked before execute(), while a new join table does not exist yet.
  const createdTable = (sql: string) => /^CREATE TABLE IF NOT EXISTS "([^"]+)"/.exec(sql)?.[1];
  const ddl = prev
    ? plan.statements.filter((s) => !s.startsWith("CREATE INDEX IF NOT EXISTS") && !(createdTable(s) && tableExists(createdTable(s)!)))
    : plan.statements;
  execute(plan);
  storeModel(next);
  syncSearch(next);

  // Optional inverse relations on targets (hasMany for belongsTo, manyToMany mirrored).
  if (opts.inverse) {
    for (const r of next.relations) {
      if (!prev?.relations.some((p) => p.name === r.name) && r.target && r.target !== next.name) addInverse(next, r);
    }
  }
  const id = ddl.length ? recordMigration(`${stamp()}_${prev ? "alter" : "create"}_${next.name}`, plan.statements) : null;
  emitSchemaChange();
  return { model: next, migration: id };
}

function addInverse(model: ModelDef, r: RelationDef) {
  const target = getModel(r.target!);
  if (target.introspected) return;
  let inverse: RelationDef | null = null;
  if (r.type === "belongsTo") inverse = { name: `${model.name}${r.unique ? "" : "_list"}`, type: r.unique ? "hasOne" : "hasMany", target: model.name, foreignKey: r.foreignKey };
  if (r.type === "manyToMany") inverse = { name: model.name, type: "manyToMany", target: model.name, through: r.through, foreignKey: r.otherKey, otherKey: r.foreignKey };
  if (!inverse || target.relations.some((x) => x.name === inverse!.name || target.fields.some((f) => f.name === inverse!.name))) return;
  const updated = normalizeModel({ ...target, relations: [...target.relations, inverse] });
  storeModel(updated);
}

export function deleteModel(name: string, opts: { dropTable?: boolean } = {}) {
  const model = getModel(name);
  for (const other of listModels()) {
    if (other.name === name) continue;
    if (other.relations.some((r) => r.target === name && (r.type === "belongsTo" || r.type === "manyToMany")))
      throw new HttpError(409, `Model "${other.name}" still has relations to "${name}"`);
  }
  const statements: string[] = [];
  if (!model.introspected && opts.dropTable !== false) {
    for (const r of model.relations) if (r.type === "manyToMany" && tableExists(r.through!)) statements.push(`DROP TABLE IF EXISTS ${q(r.through!)}`);
    statements.push(`DROP TABLE IF EXISTS ${q(model.table)}`);
    execute({ statements, rebuild: false });
  }
  // Drop inverse relations that point to the removed model.
  for (const other of listModels()) {
    if (other.relations.some((r) => r.target === name)) storeModel({ ...other, relations: other.relations.filter((r) => r.target !== name) });
  }
  unstoreModel(name);
  dropSearch(name);
  run(`DELETE FROM _sr_translations WHERE model = ?`, [name]);
  run(`DELETE FROM _sr_app_notes WHERE model = ?`, [name]);
  // Collaboration rows (the tables exist once the server has started at least once).
  for (const t of ["_sr_comments", "_sr_locks"]) if (get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, [t])) run(`DELETE FROM ${t} WHERE model = ?`, [name]);
  if (statements.length) recordMigration(`${stamp()}_drop_${name}`, statements);
  emitSchemaChange();
}

function checkComponent(def: ComponentDef) {
  if (def.fields?.some((f) => f.type === "password")) throw new HttpError(400, "A component is stored as JSON and always readable: put the password field on the model");
}

export function saveComponent(input: ComponentDef) {
  if (!IDENT.test(input.name)) throw new HttpError(400, `Invalid component name: ${input.name}`);
  const def: ComponentDef = { name: input.name, description: input.description, fields: input.fields ?? [] };
  for (const f of def.fields) if (!IDENT.test(f.name)) throw new HttpError(400, `Invalid field name: ${f.name}`);
  checkComponent(def);
  storeComponent(def);
  recordMigration(`${stamp()}_component_${def.name}`, [`-- component ${def.name} (stored as JSON, no DDL)`]);
  emitSchemaChange();
  return def;
}

export function deleteComponent(name: string) {
  const users = listModels().filter((m) => m.fields.some((f) => f.type === "component" && f.component === name));
  if (users.length) throw new HttpError(409, `Component used by: ${users.map((m) => m.name).join(", ")}`);
  unstoreComponent(name);
  emitSchemaChange();
}

/** Schema-as-code: apply a declarative schema (from another environment) to this database. */
export function applySchema(schema: { models: ModelDef[]; components?: ComponentDef[] }, opts: { dryRun?: boolean } = {}) {
  const report: { model: string; statements: string[] }[] = [];
  for (const c of schema.components ?? []) {
    checkComponent(c);
    if (!opts.dryRun) storeComponent(c);
  }
  // Models without relations first, then the rest, so targets exist.
  const pendingModels = new Map(schema.models.map((m) => [m.name, normalizeModel(m)]));
  guardPasswords([...pendingModels.values()]);
  const ordered = [...pendingModels.values()].sort((a, b) => a.relations.length - b.relations.length);
  const done = new Set<string>();
  const visit = (m: ModelDef, stack = new Set<string>()) => {
    if (done.has(m.name) || stack.has(m.name)) return;
    stack.add(m.name);
    for (const r of m.relations) if (r.type === "belongsTo" && r.target && pendingModels.has(r.target)) visit(pendingModels.get(r.target)!, stack);
    done.add(m.name);
    if (m.introspected) return;
    const plan = planModel(m, { pending: pendingModels });
    const changed = plan.statements.filter((s) => !s.startsWith("CREATE INDEX IF NOT EXISTS") && !s.startsWith("CREATE TABLE IF NOT EXISTS"));
    report.push({ model: m.name, statements: plan.statements });
    if (!opts.dryRun) {
      // Join tables may target models created later: retry them after.
      execute({ statements: plan.statements.filter((s) => !s.startsWith("CREATE TABLE IF NOT EXISTS")), rebuild: plan.rebuild });
      storeModel(m);
      syncSearch(m);
      if (changed.length) recordMigration(`${stamp()}_sync_${m.name}`, plan.statements);
    }
  };
  for (const m of ordered) visit(m);
  if (!opts.dryRun) {
    for (const m of pendingModels.values()) for (const r of m.relations) {
      const sql = joinTableSql(m, r, pendingModels);
      if (sql) db.exec(sql);
    }
    emitSchemaChange();
  }
  return report;
}

export function listMigrations() {
  return all(`SELECT id, name, env, sql, applied_at FROM _sr_migrations ORDER BY id DESC`);
}
