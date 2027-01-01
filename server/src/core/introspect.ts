import { database, getOne, q } from "../lib/db/index.js";
import { emitSchemaChange, hasModel, listModels, normalizeModel, oneAtATime, storeModel } from "./registry.js";
import { IDENT, type FieldDef, type FieldType, type ModelDef, type RelationDef } from "./types.js";

function mapType(declared: string, name: string): FieldType {
  const t = declared.toUpperCase();
  if (/BOOL/.test(t)) return "boolean";
  if (/INT/.test(t)) return "integer";
  if (/REAL|FLOA|DOUB|NUMERIC|DECIMAL/.test(t)) return "float";
  if (/JSON/.test(t)) return "json";
  if (t === "UUID") return "uuid";
  if (/DATE|TIME/.test(t) || /_at$/.test(name)) return /^DATE$/.test(t) ? "date" : "datetime";
  if (/TEXT|CLOB/.test(t) && !/CHAR/.test(t)) return "text";
  return "string";
}

function parseDefault(value: string | null): unknown {
  if (value === null) return undefined;
  if (/^'.*'$/s.test(value)) return value.slice(1, -1).replace(/''/g, "'");
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return undefined; // expressions such as CURRENT_TIMESTAMP stay in the database
}

/**
 * Reads tables that Stingray does not know yet and registers them as models, without touching
 * them: columns become fields, foreign keys become belongsTo, and the inverse hasMany is added.
 */
export const introspect = oneAtATime(async function introspect(opts: { tables?: string[] } = {}) {
  const tables = await foreignTables();
  const known = new Set(listModels().map((m) => m.table));
  const joinTables = new Set(listModels().flatMap((m) => m.relations.filter((r) => r.type === "manyToMany").map((r) => r.through!)));
  const candidates = tables.filter((t) => !known.has(t) && !joinTables.has(t) && IDENT.test(t) && (!opts.tables || opts.tables.includes(t)));

  const created: ModelDef[] = [];
  for (const table of candidates) {
    const cols = await database.columns(table);
    const fks = await database.foreignKeys(table);
    const uniqueCols = new Set(await database.uniqueColumns(table));
    const pkCols = cols.filter((c) => c.key);
    if (pkCols.length !== 1) {
      console.warn(`[stingray] skipped table "${table}": needs exactly one primary key column`);
      continue;
    }
    const pk = pkCols[0];
    const fkCols = new Set(fks.map((f) => f.column));
    // A column of Stingray password hashes (a table kept when its model was deleted) stays unreadable.
    const hashed = new Set<string>();
    for (const c of cols) if (await getOne(`SELECT 1 FROM ${q(table)} WHERE ${database.sql.like(`CAST(${q(c.name)} AS TEXT)`)} LIMIT 1`, ["scrypt$%"])) hashed.add(c.name);
    const fields: FieldDef[] = cols
      .filter((c) => !c.key && !fkCols.has(c.name) && IDENT.test(c.name))
      .map((c) => ({
        name: c.name,
        type: hashed.has(c.name) ? ("password" as const) : mapType(c.type, c.name),
        required: c.required,
        unique: (!hashed.has(c.name) && uniqueCols.has(c.name)) || undefined,
        default: hashed.has(c.name) ? undefined : parseDefault(c.default),
      }));
    const relations: RelationDef[] = fks
      .filter((f) => IDENT.test(f.column))
      .map((f) => ({
        name: f.column.replace(/_id$/i, "") || `${f.table}_ref`,
        type: "belongsTo" as const,
        target: f.table,
        foreignKey: f.column,
        unique: uniqueCols.has(f.column) || undefined,
        onDelete: (f.onDelete as RelationDef["onDelete"]) || undefined,
      }));
    const hasTimestamps = cols.some((c) => c.name === "created_at") && cols.some((c) => c.name === "updated_at");
    const hasSoftDelete = cols.some((c) => c.name === "deleted_at");
    const model = normalizeModel({
      name: table,
      table,
      primaryKey: pk.name,
      primaryKeyType: /INT/i.test(pk.type) ? "INTEGER" : "TEXT",
      fields: fields.filter((f) => !(hasTimestamps && (f.name === "created_at" || f.name === "updated_at")) && !(hasSoftDelete && f.name === "deleted_at")),
      relations,
      timestamps: hasTimestamps,
      softDelete: hasSoftDelete,
      introspected: true,
      revisions: true,
    });
    created.push(model);
  }

  // Relations whose target is a table we are not importing are dropped.
  const names = new Set([...listModels().map((m) => m.name), ...created.map((m) => m.name)]);
  for (const m of created) {
    m.relations = m.relations.filter((r) => names.has(r.target!));
    // Avoid a relation named like a field.
    for (const r of m.relations) if (m.fields.some((f) => f.name === r.name)) r.name = `${r.name}_rel`;
  }
  for (const m of created) await storeModel(m);
  // Inverse hasMany on targets.
  for (const m of created) {
    for (const r of m.relations) {
      if (r.type !== "belongsTo" || !hasModel(r.target!)) continue;
      const target = listModels().find((x) => x.name === r.target)!;
      const inverseName = `${m.name}${r.unique ? "" : ""}`;
      if (target.relations.some((x) => x.name === inverseName) || target.fields.some((f) => f.name === inverseName)) continue;
      await storeModel({ ...target, relations: [...target.relations, { name: inverseName, type: r.unique ? "hasOne" : "hasMany", target: m.name, foreignKey: r.foreignKey }] });
    }
  }
  if (created.length) await emitSchemaChange();
  return { imported: created.map((m) => m.name), skipped: tables.filter((t) => known.has(t)) };
});

/** The tables that are not Stingray's own. */
const foreignTables = async () => (await database.tables()).filter((t) => !t.view && !t.name.startsWith("_sr_") && !t.name.startsWith("__sr_")).map((t) => t.name);

export async function listUnmanagedTables() {
  const known = new Set(listModels().map((m) => m.table));
  const joinTables = new Set(listModels().flatMap((m) => m.relations.filter((r) => r.type === "manyToMany").map((r) => r.through!)));
  return (await foreignTables()).filter((t) => !known.has(t) && !joinTables.has(t));
}
