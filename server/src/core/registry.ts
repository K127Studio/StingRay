import { getAll, now, run } from "../lib/db/index.js";
import { normalizeModelPagination } from "./pagination.js";
import { HttpError, IDENT, type ComponentDef, type FieldDef, type IndexDef, type ModelDef, type RelationDef } from "./types.js";

const models = new Map<string, ModelDef>();
const components = new Map<string, ComponentDef>();
const listeners = new Set<() => unknown>();

export async function loadRegistry() {
  // Both read before the maps are touched: a request in between finds the old ones, not half of the new.
  const modelRows = await getAll<{ definition: string }>(`SELECT definition FROM _sr_models ORDER BY name`);
  const componentRows = await getAll<{ definition: string }>(`SELECT definition FROM _sr_components ORDER BY name`);
  models.clear();
  components.clear();
  for (const row of modelRows) {
    const def = normalizeModel(JSON.parse(row.definition));
    models.set(def.name, def);
  }
  for (const row of componentRows) {
    const def = JSON.parse(row.definition) as ComponentDef;
    components.set(def.name, def);
  }
}

export function onSchemaChange(fn: () => unknown) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export async function emitSchemaChange() {
  for (const fn of listeners) await fn();
}

let changing: Promise<unknown> = Promise.resolve();
/** Changes of the schema go one at a time: each compares the tables with the models as the one before left them. */
export const oneAtATime =
  <A extends unknown[], R>(change: (...args: A) => Promise<R>) =>
  (...args: A): Promise<R> => {
    const mine = changing.then(() => change(...args));
    changing = mine.catch(() => {});
    return mine;
  };

export const listModels = () => [...models.values()];
export const hasModel = (name: string) => models.has(name);
export function getModel(name: string): ModelDef {
  const model = models.get(name);
  if (!model) throw new HttpError(404, `Unknown model: ${name}`);
  return model;
}

export const listComponents = () => [...components.values()];
export function getComponent(name: string) {
  const component = components.get(name);
  if (!component) throw new HttpError(404, `Unknown component: ${name}`);
  return component;
}

export async function storeModel(def: ModelDef) {
  await run(
    `INSERT INTO _sr_models (name, table_name, definition, introspected, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET table_name = excluded.table_name, definition = excluded.definition,
       introspected = excluded.introspected, updated_at = excluded.updated_at`,
    [def.name, def.table, def, def.introspected ? 1 : 0, now(), now()],
  );
  models.set(def.name, def);
}

export async function unstoreModel(name: string) {
  await run(`DELETE FROM _sr_models WHERE name = ?`, [name]);
  models.delete(name);
}

export async function storeComponent(def: ComponentDef) {
  await run(
    `INSERT INTO _sr_components (name, definition, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET definition = excluded.definition, updated_at = excluded.updated_at`,
    [def.name, def, now()],
  );
  components.set(def.name, def);
}

export async function unstoreComponent(name: string) {
  await run(`DELETE FROM _sr_components WHERE name = ?`, [name]);
  components.delete(name);
}

const RESERVED = new Set(["id", "created_at", "updated_at", "deleted_at", "_status", "_published_at", "_publish_at", "_draft", "_translations", "_locale"]);
/** Users, keys, settings: a model on top of these would open them to whoever edits the schema. */
const INTERNAL_TABLE = /^(_sr_|__sr_|sqlite_)/i;
const SEARCHABLE = new Set(["string", "text", "richtext", "enum", "uuid"]);
/** No column to index, or one that is never compared or sorted as it is. */
const UNINDEXABLE = new Set(["virtual", "password", "json", "component", "richtext"]);

export function normalizeModel(input: Partial<ModelDef> & { name: string }): ModelDef {
  if (!input?.name || !IDENT.test(input.name)) throw new HttpError(400, `Invalid model name: ${input?.name}`);
  if (input.name.startsWith("_sr_")) throw new HttpError(400, "Model names cannot start with _sr_");
  const def: ModelDef = {
    name: input.name,
    table: input.table || input.name,
    primaryKey: input.primaryKey || "id",
    primaryKeyType: input.primaryKeyType ?? "INTEGER",
    fields: (input.fields ?? []).map((f) => ({ ...f })) as FieldDef[],
    relations: (input.relations ?? []).map((r) => ({ ...r })) as RelationDef[],
    timestamps: input.timestamps ?? !input.introspected,
    softDelete: input.softDelete ?? false,
    revisions: input.revisions ?? true,
    realtime: input.realtime ?? true,
    cache: { enabled: false, ttl: 60, ...(input.cache ?? {}) },
    i18n: { enabled: false, locales: ["en", "it"], defaultLocale: "en", ...(input.i18n ?? {}) },
    drafts: input.drafts ?? false,
    workflow: { enabled: false, publishRoles: [], ...(input.workflow ?? {}) },
    previewUrl: input.previewUrl?.trim() || undefined,
    singleton: input.singleton ?? false,
    search: { enabled: false, fields: [], ...(input.search ?? {}) },
    introspected: input.introspected ?? false,
    description: input.description,
  };
  if (def.introspected && (def.drafts || def.singleton)) throw new HttpError(400, "Drafts and singletons need a managed table (not introspected)");
  if (def.workflow.enabled && !def.drafts) throw new HttpError(400, "The review workflow needs drafts turned on");
  if (def.previewUrl && !/^https?:\/\//.test(def.previewUrl)) throw new HttpError(400, "Preview URL must start with http(s)://");
  if (!IDENT.test(def.table)) throw new HttpError(400, `Invalid table name: ${def.table}`);
  if (INTERNAL_TABLE.test(def.table)) throw new HttpError(400, `Table "${def.table}" belongs to Stingray`);
  const seen = new Set<string>();
  for (const f of def.fields) {
    if (!IDENT.test(f.name)) throw new HttpError(400, `Invalid field name: ${f.name}`);
    if (!def.introspected && RESERVED.has(f.name)) throw new HttpError(400, `Field name "${f.name}" is reserved`);
    if (seen.has(f.name)) throw new HttpError(400, `Duplicate field: ${f.name}`);
    if (f.type === "enum" && !f.enumValues?.length) throw new HttpError(400, `Enum field "${f.name}" needs values`);
    if (f.type === "component" && !f.component) throw new HttpError(400, `Component field "${f.name}" needs a component`);
    if (f.type === "virtual" && !f.expression) throw new HttpError(400, `Virtual field "${f.name}" needs an expression`);
    if (f.type === "password") {
      if (def.drafts) throw new HttpError(400, `Password field "${f.name}": not on models with drafts, where pending changes are visible`);
      delete f.default;
      delete f.unique;
      delete f.translatable;
    }
    if (!f.index || UNINDEXABLE.has(f.type)) delete f.index;
    if (!f.textIndex || def.introspected || !["string", "text"].includes(f.type)) delete f.textIndex;
    if (f.perLanguage) {
      if (!["string", "text", "json"].includes(f.type)) throw new HttpError(400, `Field "${f.name}": only string, text and json can hold every language in one column`);
      if (!def.i18n.enabled) throw new HttpError(400, `Field "${f.name}": languages need i18n turned on`);
      if (f.translatable) throw new HttpError(400, `Field "${f.name}": either translatable or every language in one column, not both`);
    } else delete f.perLanguage;
    if (f.validation?.pattern) {
      try {
        new RegExp(f.validation.pattern);
      } catch {
        throw new HttpError(400, `Field "${f.name}": invalid pattern`);
      }
    }
    seen.add(f.name);
  }
  const passwords = def.fields.filter((f) => f.type === "password").map((f) => f.name.toLowerCase());
  for (const f of def.fields) {
    const words: string[] = f.type === "virtual" ? (f.expression!.toLowerCase().match(/\w+/g) ?? []) : [];
    if (words.some((w) => passwords.includes(w))) throw new HttpError(400, `Virtual field "${f.name}" cannot read a password field`);
    if (words.some((w) => INTERNAL_TABLE.test(w))) throw new HttpError(400, `Virtual field "${f.name}" cannot read Stingray's own tables`);
    if (!f.condition) continue;
    if (passwords.includes(f.condition.field.toLowerCase())) throw new HttpError(400, `Field "${f.name}": a condition cannot use a password`);
    if (f.condition.field === f.name || !def.fields.some((x) => x.name === f.condition!.field)) throw new HttpError(400, `Field "${f.name}": condition needs another field of this model`);
    if (!["eq", "neq", "in", "truthy", "falsy"].includes(f.condition.op)) throw new HttpError(400, `Field "${f.name}": unknown condition operator`);
  }
  def.search.fields = def.search.fields.filter((n) => def.fields.some((f) => f.name === n && SEARCHABLE.has(f.type)));
  if (def.search.enabled && !def.search.fields.length) throw new HttpError(400, "Full-text search needs at least one text field");
  for (const r of def.relations) {
    if (!IDENT.test(r.name)) throw new HttpError(400, `Invalid relation name: ${r.name}`);
    if (seen.has(r.name)) throw new HttpError(400, `Relation "${r.name}" clashes with another field`);
    seen.add(r.name);
    if (r.type !== "morphTo" && !r.target) throw new HttpError(400, `Relation "${r.name}" needs a target`);
    if (r.type === "belongsTo") r.foreignKey ||= `${r.name}_id`;
    if (r.type === "hasMany" || r.type === "hasOne") r.foreignKey ||= `${def.name}_id`;
    if (r.type === "manyToMany") {
      r.through ||= [def.name, r.target!].sort().join("_") + "_links";
      r.foreignKey ||= `${def.name}_id`;
      r.otherKey ||= r.foreignKey === `${r.target}_id` ? `${r.name}_id` : `${r.target}_id`;
    }
    for (const name of [r.foreignKey, r.through, r.otherKey]) if (name && !IDENT.test(name)) throw new HttpError(400, `Relation "${r.name}": invalid name ${name}`);
    if (r.through && INTERNAL_TABLE.test(r.through)) throw new HttpError(400, `Table "${r.through}" belongs to Stingray`);
    if (r.type === "morphTo") r.morphTypes ??= [];
  }
  const indexes = normalizeIndexes(def, input.indexes);
  if (indexes.length) def.indexes = indexes;
  const pagination = normalizeModelPagination(def, input.pagination);
  if (pagination) def.pagination = pagination;
  return def;
}

function normalizeIndexes(def: ModelDef, input: IndexDef[] = []): IndexDef[] {
  if (!input.length) return [];
  if (def.introspected) throw new HttpError(400, "Indexes need a managed table: an introspected one is never altered");
  const usable = indexableColumns(def);
  const seen = new Set<string>();
  const out: IndexDef[] = [];
  for (const { fields, unique } of input) {
    if (!Array.isArray(fields) || !fields.length) throw new HttpError(400, "An index needs at least one field");
    for (const name of fields) if (!usable.includes(name)) throw new HttpError(400, `Index on "${name}": not a column of ${def.name} that can be indexed`);
    if (new Set(fields).size !== fields.length) throw new HttpError(400, `Index on ${fields.join(", ")}: the same field twice`);
    const key = `${!!unique} ${fields.join(" ")}`;
    if (!seen.has(key)) out.push({ fields: [...fields], ...(unique && { unique: true }) });
    seen.add(key);
  }
  return out;
}

/** The columns an index can be on: relations by their column ("author_id"), not by name. */
export const indexableColumns = (model: ModelDef) => physicalColumns(model).filter((c) => c !== "_draft" && !UNINDEXABLE.has(fieldOf(model, c)?.type ?? ""));

/** Physical columns readable on a model (pk, fields, fks, system columns): no virtual ones, no passwords. */
export function physicalColumns(model: ModelDef): string[] {
  const cols = [model.primaryKey, ...model.fields.filter((f) => f.type !== "virtual" && f.type !== "password").map((f) => f.name)];
  for (const r of model.relations) {
    if (r.type === "belongsTo") cols.push(r.foreignKey!);
    if (r.type === "morphTo") cols.push(`${r.name}_type`, `${r.name}_id`);
  }
  if (model.timestamps) cols.push("created_at", "updated_at");
  if (model.softDelete) cols.push("deleted_at");
  if (model.drafts) cols.push("_status", "_published_at", "_publish_at", "_draft");
  return [...new Set(cols)];
}

/** Whether a row may have no value there. */
export function isNullable(model: ModelDef, column: string) {
  if (column === model.primaryKey) return false;
  const field = fieldOf(model, column);
  return !(field ? field.required && !field.condition && field.type !== "virtual" && !model.introspected : column === "_status");
}

export function fieldOf(model: ModelDef, name: string) {
  return model.fields.find((f) => f.name === name);
}
export function relationOf(model: ModelDef, name: string) {
  return model.relations.find((r) => r.name === name);
}
