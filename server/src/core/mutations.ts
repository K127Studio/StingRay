import { randomUUID } from "node:crypto";
import { hashPassword } from "./auth.js";
import { getAll, database, getOne, insert, now, q, run, transaction } from "../lib/db/index.js";
import { cache } from "./cache.js";
import { publish, type ChangeAuthor, type DataEvent } from "./events.js";
import { appStore } from "./requestinfo.js";
import { runAfter, runBefore } from "./hooks.js";
import { authorize, authorizeWhole, isAdmin, keyMayPublish, stripFields, type Grant, type Where } from "./permissions.js";
import { compileForBulk, decodeRow, matchesFilter, rawRecord } from "./query.js";
import { getComponent, getModel, listModels, relationOf } from "./registry.js";
import { assertNotLocked, addComment } from "./collab.js";
import { toRichText } from "./richtext.js";
import { indexRecord, unindexRecord } from "./search.js";
import { checkRules, conditionMet } from "./validation.js";
import { DRAFT_COLUMNS, HttpError, SYSTEM_CTX, type FieldDef, type ModelDef, type PublishStatus, type RequestContext } from "./types.js";

type Data = Record<string, any>;

/* ----------------------------------------------------------------- validation */

async function validateValue(f: FieldDef, value: unknown, path: string): Promise<unknown> {
  const v = await coerceValue(f, value, path);
  checkRules(f, v, path);
  return f.type === "password" && v !== null ? hashPassword(v as string) : v;
}

async function coerceValue(f: FieldDef, value: unknown, path: string): Promise<unknown> {
  if (value === null || value === undefined) return null;
  const bad = (expected: string) => new HttpError(400, `Field "${path}" must be ${expected}`);
  switch (f.type) {
    case "string":
    case "text":
    case "uuid":
    case "password":
      if (typeof value === "object") throw bad("a string");
      return String(value);
    case "enum":
      if (!f.enumValues?.includes(String(value))) throw bad(`one of: ${f.enumValues?.join(", ")}`);
      return String(value);
    case "integer": {
      const n = Number(value);
      if (!Number.isInteger(n) || value === "" || typeof value === "boolean") throw bad("an integer");
      return n;
    }
    case "float": {
      const n = Number(value);
      if (!Number.isFinite(n) || value === "" || typeof value === "boolean") throw bad("a number");
      return n;
    }
    case "boolean":
      if (typeof value === "boolean") return value;
      if (value === 1 || value === "1" || value === "true") return true;
      if (value === 0 || value === "0" || value === "false") return false;
      throw bad("a boolean");
    case "datetime": {
      const d = new Date(value as string);
      if (Number.isNaN(d.getTime())) throw bad("a date-time");
      return d.toISOString();
    }
    case "date": {
      const s = String(value);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw bad("a date (YYYY-MM-DD)");
      return s;
    }
    case "json":
      return typeof value === "string" ? safeJson(value, path) : value;
    case "richtext":
      return toRichText(value, path);
    case "media": {
      const n = Number(value);
      if (!await getOne(`SELECT 1 FROM _sr_media WHERE id = ?`, [n])) throw bad("an existing media id");
      return n;
    }
    case "component": {
      const component = getComponent(f.component!);
      const check = async (obj: unknown, p: string) => {
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new HttpError(400, `Field "${p}" must be an object`);
        const out: Data = {};
        for (const cf of component.fields) {
          const v = (obj as Data)[cf.name];
          if ((v === undefined || v === null || v === "") && cf.required && conditionMet(cf.condition, obj as Data)) throw new HttpError(400, `Field "${p}.${cf.name}" is required`);
          if (v !== undefined) out[cf.name] = await validateValue(cf, v, `${p}.${cf.name}`);
        }
        return out;
      };
      const parsed = typeof value === "string" ? safeJson(value, path) : value;
      if (f.repeatable) {
        if (!Array.isArray(parsed)) throw bad("an array");
        const items: Data[] = [];
        for (const [i, item] of parsed.entries()) items.push(await check(item, `${path}[${i}]`));
        return items;
      }
      return check(parsed, path);
    }
    default:
      return value;
  }
}

function safeJson(value: string, path: string) {
  try {
    return JSON.parse(value);
  } catch {
    throw new HttpError(400, `Field "${path}" must be valid JSON`);
  }
}

interface Prepared {
  columns: Data;
  links: Record<string, (string | number)[]>;
  translations: Record<string, Data>;
}

/** Admins and, with the review workflow on, its publish roles and the API keys that may publish. Without workflow anyone who may update. */
export function canPublish(ctx: RequestContext, model: ModelDef) {
  return isAdmin(ctx) || !model.workflow.enabled || (ctx.kind === "user" && model.workflow.publishRoles.includes(ctx.role)) || keyMayPublish(ctx, model.name);
}

const STATUSES: PublishStatus[] = ["draft", "in_review", "published"];
const isEmpty = (v: unknown) => v === undefined || v === null || v === "";

async function prepareData(model: ModelDef, input: Data, grant: Grant, mode: "create" | "update", ctx: RequestContext, previous?: Data | null): Promise<Prepared> {
  const columns: Data = {};
  const links: Record<string, (string | number)[]> = {};
  let translations: Record<string, Data> = {};
  let status: PublishStatus | undefined;

  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (key === "_status") {
      if (!model.drafts) throw new HttpError(400, `Model ${model.name} has no drafts`);
      if (!STATUSES.includes(value)) throw new HttpError(400, `_status must be one of: ${STATUSES.join(", ")}`);
      status = value;
      continue;
    }
    // The other draft columns are managed by publish / schedule / draft operations.
    if ((DRAFT_COLUMNS as readonly string[]).includes(key)) continue;
    if (key === "_translations") {
      if (!model.i18n.enabled) throw new HttpError(400, `Model ${model.name} has no i18n`);
      translations = checkTranslations(model, value ?? {});
      continue;
    }
    if (key === model.primaryKey && mode === "create" && model.primaryKeyType === "TEXT") {
      columns[key] = String(value);
      continue;
    }
    if (["created_at", "updated_at", "deleted_at", model.primaryKey].includes(key)) continue;
    if (grant.readonly.includes(key) && !(grant.presets && key in grant.presets)) throw new HttpError(403, `Field "${key}" is read-only for your role`);
    const field = model.fields.find((f) => f.name === key);
    if (field) {
      if (field.type === "virtual") throw new HttpError(400, `Field "${key}" is computed and cannot be written`);
      // The stored password is never shown, so a form sends it back empty: that keeps it.
      if (field.type === "password" && value === "") continue;
      columns[key] = await validateValue(field, value, key);
      continue;
    }
    const rel = relationOf(model, key);
    if (rel?.type === "belongsTo") {
      columns[rel.foreignKey!] = value && typeof value === "object" ? (value as Data).id : value;
      continue;
    }
    if (rel?.type === "manyToMany") {
      if (!Array.isArray(value)) throw new HttpError(400, `Relation "${key}" expects an array of ids`);
      links[key] = value.map((v) => (v && typeof v === "object" ? v.id : v));
      continue;
    }
    if (rel?.type === "morphTo") {
      if (value === null) {
        columns[`${rel.name}_type`] = null;
        columns[`${rel.name}_id`] = null;
      } else {
        if (!value.type || value.id === undefined) throw new HttpError(400, `Relation "${key}" expects { type, id }`);
        if (rel.morphTypes?.length && !rel.morphTypes.includes(value.type)) throw new HttpError(400, `Type "${value.type}" not allowed on "${key}"`);
        columns[`${rel.name}_type`] = value.type;
        columns[`${rel.name}_id`] = String(value.id);
      }
      continue;
    }
    const fkRel = model.relations.find((r) => r.type === "belongsTo" && r.foreignKey === key);
    if (fkRel) {
      columns[key] = value;
      continue;
    }
    if (model.relations.find((r) => r.type === "morphTo" && (key === `${r.name}_type` || key === `${r.name}_id`))) {
      columns[key] = value;
      continue;
    }
    throw new HttpError(400, `Unknown field "${key}" on ${model.name}`);
  }

  for (const [k, v] of Object.entries(grant.presets ?? {})) columns[k] = v;

  if (model.drafts) {
    if (status === "published" && previous?._status !== "published" && !canPublish(ctx, model)) throw new HttpError(403, "Your role cannot publish: submit for review instead");
    if (status) columns._status = status;
    else if (mode === "create") columns._status = "draft";
    if (status === "published" && previous?._status !== "published") {
      columns._published_at = now();
      columns._publish_at = null;
    }
  }

  if (mode === "create") {
    for (const f of model.fields) {
      if (f.type === "virtual") continue;
      if (columns[f.name] === undefined || columns[f.name] === null) {
        if (f.default === "$now") columns[f.name] = now();
        else if (f.default === "$uuid") columns[f.name] = randomUUID();
        else if (f.default === "$user.id") columns[f.name] = ctx.user?.id ?? null;
        else if (f.default !== undefined && f.default !== null && f.default !== "") columns[f.name] = undefined;
        if (f.required && conditionMet(f.condition, columns) && (columns[f.name] === undefined || columns[f.name] === null) && (f.default === undefined || f.default === null || f.default === "")) {
          throw new HttpError(400, `Field "${f.name}" is required`);
        }
      }
    }
    for (const r of model.relations) {
      if (r.type === "belongsTo" && r.required && (columns[r.foreignKey!] === undefined || columns[r.foreignKey!] === null)) {
        throw new HttpError(400, `Relation "${r.name}" is required`);
      }
    }
    if (model.timestamps) columns.created_at = columns.updated_at = now();
    if (model.primaryKeyType === "TEXT" && !columns[model.primaryKey]) columns[model.primaryKey] = randomUUID();
  } else {
    const merged = { ...(previous ?? {}), ...columns };
    for (const f of model.fields) {
      if (!f.required || !conditionMet(f.condition, merged)) continue;
      if (f.type === "password" && !(f.name in columns)) continue;
      // Unconditional fields are checked when written; conditional ones whenever their condition holds.
      if ((f.name in columns || f.condition) && isEmpty(merged[f.name])) throw new HttpError(400, `Field "${f.name}" is required`);
    }
    if (model.timestamps) columns.updated_at = now();
  }
  for (const k of Object.keys(columns)) if (columns[k] === undefined) delete columns[k];
  return { columns, links, translations };
}

/* ----------------------------------------------------------------- write helpers */

async function writeLinks(model: ModelDef, id: string | number, links: Prepared["links"]) {
  for (const [name, ids] of Object.entries(links)) {
    const rel = relationOf(model, name)!;
    await run(`DELETE FROM ${q(rel.through!)} WHERE ${q(rel.foreignKey!)} = ?`, [id]);
    // The join table may be a model of its own.
    await cache.invalidateTable(rel.through!, true);
    for (const other of new Set(ids)) await run(`INSERT INTO ${q(rel.through!)} (${q(rel.foreignKey!)}, ${q(rel.otherKey!)}) VALUES (?, ?) ON CONFLICT DO NOTHING`, [id, other]);
  }
}

/** Validated translations, ready to store: unknown fields are refused, rich text is checked like the field itself. */
function checkTranslations(model: ModelDef, translations: Prepared["translations"]): Prepared["translations"] {
  const translatable = new Set(model.fields.filter((f) => f.translatable).map((f) => f.name));
  const out: Prepared["translations"] = {};
  for (const [locale, values] of Object.entries(translations)) {
    if (!/^[a-z]{2}(-[A-Z]{2})?$/.test(locale)) throw new HttpError(400, `Invalid locale: ${locale}`);
    if (locale === model.i18n.defaultLocale) continue;
    out[locale] = {};
    for (const [k, v] of Object.entries(values ?? {})) {
      if (!translatable.has(k)) throw new HttpError(400, `Field "${k}" is not translatable`);
      out[locale][k] = v !== null && v !== "" && model.fields.find((f) => f.name === k)?.type === "richtext" ? toRichText(v, `${k} (${locale})`) : v;
    }
  }
  return out;
}

/** Field by field, `over` on top of `base`. */
export function mergeTranslations(base: Prepared["translations"] | undefined, over: Prepared["translations"] | undefined): Prepared["translations"] {
  const out = { ...(base ?? {}) };
  for (const [locale, values] of Object.entries(over ?? {})) out[locale] = { ...out[locale], ...values };
  return out;
}

/** The live translations of a record, by locale. */
export async function readTranslations(model: ModelDef, id: string | number): Promise<Prepared["translations"]> {
  return Object.fromEntries((await getAll<{ locale: string; data: string }>(`SELECT locale, data FROM _sr_translations WHERE model = ? AND record_id = ?`, [model.name, String(id)])).map((r) => [r.locale, JSON.parse(r.data)]));
}

async function storeTranslations(model: ModelDef, id: string | number, translations: Prepared["translations"]) {
  if (!Object.keys(translations).length) return;
  const merged = mergeTranslations(await readTranslations(model, id), translations);
  for (const locale of Object.keys(translations)) {
    await run(
      `INSERT INTO _sr_translations (model, record_id, locale, data) VALUES (?, ?, ?, ?) ON CONFLICT(model, record_id, locale) DO UPDATE SET data = excluded.data`,
      [model.name, String(id), locale, merged[locale]],
    );
  }
}

async function saveRevision(model: ModelDef, id: string | number, action: string, snapshot: Data | null, ctx: RequestContext) {
  if (!model.revisions) return;
  const actor = ctx.user?.email ?? (ctx.apiKey ? `api-key:${ctx.apiKey.name}` : ctx.kind);
  await run(`INSERT INTO _sr_revisions (model, record_id, action, snapshot, user_id, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
    model.name,
    String(id),
    action,
    snapshot,
    ctx.user?.id ?? null,
    actor,
    now(),
  ]);
}

function redact(ctx: RequestContext, model: ModelDef, row: Data | null) {
  if (!row) return row;
  let hidden: string[] = [];
  try {
    hidden = authorize(ctx, model.name, "read").hidden;
  } catch {
    return { [model.primaryKey]: row[model.primaryKey] };
  }
  return stripFields(row, hidden);
}

function authorOf(ctx: RequestContext): ChangeAuthor {
  const app = appStore.getStore();
  if (app) return { kind: "app", id: null, name: app };
  return { kind: ctx.kind, id: ctx.user?.id ?? ctx.apiKey?.id ?? null, name: ctx.apiKey?.name ?? null };
}

/** What is kept about a record outside its table. */
async function forgetRecord(model: ModelDef, id: string | number) {
  for (const table of ["_sr_translations", "_sr_app_notes"]) await run(`DELETE FROM ${table} WHERE model = ? AND record_id = ?`, [model.name, String(id)]);
}

async function finalize(ctx: RequestContext, model: ModelDef, event: DataEvent, given: string | number, record: Data | null, previous: Data | null) {
  // From an address it is text, also when the id is a number.
  const id = (record ?? previous)?.[model.primaryKey] ?? given;
  await cache.invalidateTable(model.table, event === "delete" && !model.softDelete);
  try {
    if (event === "delete" && !model.softDelete) await unindexRecord(model, id);
    else await indexRecord(model, id);
  } catch (error) {
    console.warn(`[stingray] search index ${model.name}:`, (error as Error).message);
  }
  await publish({ model: model.name, event, id, record, previous, at: now(), by: authorOf(ctx) });
  const hook = event === "create" ? "afterCreate" : event === "delete" ? "afterDelete" : "afterUpdate";
  runAfter(hook, { model, ctx, id, result: record, previous });
}

function translateSqlError(error: unknown): never {
  const refused = database.violation(error);
  if (!refused) throw error;
  if (refused.kind === "foreignKey") throw new HttpError(409, "Foreign key constraint failed: referenced record missing or still in use");
  throw new HttpError(refused.kind === "unique" ? 409 : 400, refused.message);
}

/* ----------------------------------------------------------------- operations */

interface CreatePlan {
  model: ModelDef;
  prepared: Prepared;
}

/** A singleton has one record. Asked again while writing: another request may have made it since. */
async function assertFree(model: ModelDef) {
  if (model.singleton && (await getOne(`SELECT 1 FROM ${q(model.table)}${model.softDelete ? ` WHERE "deleted_at" IS NULL` : ""} LIMIT 1`)))
    throw new HttpError(409, `${model.name} is a singleton and already has its record: update it instead`);
}

async function planCreate(ctx: RequestContext, model: ModelDef, input: Data): Promise<CreatePlan> {
  const grant = authorize(ctx, model.name, "create");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "Body must be an object");
  await assertFree(model);
  const ev = await runBefore("beforeCreate", { model, ctx, data: { ...input } });
  return { model, prepared: await prepareData(model, ev.data ?? {}, grant, "create", ctx) };
}

/** An INSERT or an UPDATE of one record that gives the record back as written, where `database.sql.returning` can. */
async function writeRow(model: ModelDef, sql: string, values: unknown[]) {
  const row = await getOne(`${sql}${database.sql.returning}`, values);
  if (!row) throw new HttpError(404, `${model.name} not found`);
  return decodeRow(model, { ...row });
}

async function applyCreate(ctx: RequestContext, plan: CreatePlan) {
  const { model, prepared } = plan;
  const cols = Object.keys(prepared.columns);
  if (model.singleton) {
    await database.lock(`singleton:${model.name}`);
    await assertFree(model);
  }
  try {
    const sql = `INSERT INTO ${q(model.table)} ${cols.length ? `(${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})` : "DEFAULT VALUES"}`;
    const values = cols.map((c) => prepared.columns[c]);
    let id = prepared.columns[model.primaryKey];
    const written = database.sql.returning ? await writeRow(model, sql, values) : null;
    if (written) id = written[model.primaryKey];
    else if (model.primaryKeyType === "TEXT") await run(sql, values);
    else id = await insert(sql, values, model.primaryKey);
    await writeLinks(model, id, prepared.links);
    await storeTranslations(model, id, prepared.translations);
    const record = written ?? (await rawRecord(model, id));
    await saveRevision(model, id, "create", record, ctx);
    return { id, record };
  } catch (error) {
    translateSqlError(error);
  }
}

export async function createRecord(ctx: RequestContext, modelName: string, input: Data) {
  const model = getModel(modelName);
  const plan = await planCreate(ctx, model, input);
  const { id, record } = await transaction(() => applyCreate(ctx, plan));
  await finalize(ctx, model, "create", id, record, null);
  return redact(ctx, model, structuredClone(record));
}

interface UpdatePlan {
  model: ModelDef;
  id: string | number;
  previous: Data;
  prepared: Prepared;
}

async function planUpdate(ctx: RequestContext, model: ModelDef, id: string | number, input: Data): Promise<UpdatePlan> {
  const grant = authorize(ctx, model.name, "update");
  const previous = await rawRecord(model, id);
  if (!previous || (model.softDelete && previous.deleted_at)) throw new HttpError(404, `${model.name} ${id} not found`);
  if (!await matchesFilter(ctx, model, id, grant.filter)) throw new HttpError(404, `${model.name} ${id} not found`);
  await assertNotLocked(ctx, model.name, id);
  const ev = await runBefore("beforeUpdate", { model, ctx, id, data: { ...input }, previous });
  return { model, id, previous, prepared: await prepareData(model, ev.data ?? {}, grant, "update", ctx, previous) };
}

async function applyUpdate(ctx: RequestContext, plan: UpdatePlan) {
  const { model, id, prepared, previous } = plan;
  const cols = Object.keys(prepared.columns);
  try {
    const sql = `UPDATE ${q(model.table)} SET ${cols.map((c) => `${q(c)} = ?`).join(", ")} WHERE ${q(model.primaryKey)} = ?`;
    const values = [...cols.map((c) => prepared.columns[c]), id];
    // First of all the row is held, so that two updates of a record follow each other: the UPDATE itself does it.
    const written = cols.length && database.sql.returning ? await writeRow(model, sql, values) : null;
    if (!written && database.sql.lockRow && !(await rawRecord(model, id, true))) throw new HttpError(404, `${model.name} ${id} not found`);
    await saveRevision(model, id, "update", previous, ctx);
    if (cols.length && !written) await run(sql, values);
    await writeLinks(model, id, prepared.links);
    await storeTranslations(model, id, prepared.translations);
    return written ?? (await rawRecord(model, id));
  } catch (error) {
    translateSqlError(error);
  }
}

export async function updateRecord(ctx: RequestContext, modelName: string, id: string | number, input: Data) {
  const model = getModel(modelName);
  const plan = await planUpdate(ctx, model, id, input);
  const record = await transaction(() => applyUpdate(ctx, plan));
  await finalize(ctx, model, "update", id, record, plan.previous);
  return redact(ctx, model, structuredClone(record));
}

interface DeletePlan {
  model: ModelDef;
  id: string | number;
  previous: Data;
}

async function planDelete(ctx: RequestContext, model: ModelDef, id: string | number): Promise<DeletePlan> {
  const grant = authorize(ctx, model.name, "delete");
  const previous = await rawRecord(model, id);
  if (!previous || (model.softDelete && previous.deleted_at)) throw new HttpError(404, `${model.name} ${id} not found`);
  if (!await matchesFilter(ctx, model, id, grant.filter)) throw new HttpError(404, `${model.name} ${id} not found`);
  await assertNotLocked(ctx, model.name, id);
  await runBefore("beforeDelete", { model, ctx, id, previous });
  return { model, id, previous };
}

async function applyDelete(ctx: RequestContext, plan: DeletePlan) {
  const { model, id, previous } = plan;
  try {
    await saveRevision(model, id, model.softDelete ? "trash" : "delete", previous, ctx);
    if (model.softDelete) await run(`UPDATE ${q(model.table)} SET "deleted_at" = ? WHERE ${q(model.primaryKey)} = ?`, [now(), id]);
    else {
      await run(`DELETE FROM ${q(model.table)} WHERE ${q(model.primaryKey)} = ?`, [id]);
      await forgetRecord(model, id);
    }
  } catch (error) {
    translateSqlError(error);
  }
}

export async function deleteRecord(ctx: RequestContext, modelName: string, id: string | number) {
  const model = getModel(modelName);
  const plan = await planDelete(ctx, model, id);
  await transaction(() => applyDelete(ctx, plan));
  await finalize(ctx, model, "delete", id, null, plan.previous);
  return { [model.primaryKey]: id, deleted: true, soft: model.softDelete };
}

/* ----------------------------------------------------------------- bulk (transactional) */

const BULK_MAX = 1000;
/** Hashing takes about 50 ms each, on purpose. */
const BULK_PASSWORDS = 100;
function checkPasswords(model: ModelDef, items: (Data | undefined)[]) {
  const names = model.fields.filter((f) => f.type === "password").map((f) => f.name);
  if (names.length && items.filter((d) => names.some((n) => d?.[n])).length > BULK_PASSWORDS) throw new HttpError(400, `At most ${BULK_PASSWORDS} records with a password per call`);
}

/** One after the other: inside a transaction there is one connection. */
async function inOrder<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (const item of items) out.push(await work(item));
  return out;
}

async function resolveIds(ctx: RequestContext, model: ModelDef, op: "update" | "delete", body: { ids?: (string | number)[]; where?: Where }) {
  if (body.ids) return body.ids;
  if (!body.where) throw new HttpError(400, "Provide ids or where");
  const grant = authorize(ctx, model.name, op);
  const { sql, params } = await compileForBulk(ctx, model, body.where, grant.filter);
  return (await getAll(`SELECT t0.${q(model.primaryKey)} AS id FROM ${q(model.table)} t0 WHERE ${sql} LIMIT ${BULK_MAX + 1}`, params)).map((r) => r.id);
}

export async function bulkCreate(ctx: RequestContext, modelName: string, items: Data[]) {
  const model = getModel(modelName);
  if (!Array.isArray(items)) throw new HttpError(400, "Body must be { items: [...] }");
  if (items.length > BULK_MAX) throw new HttpError(400, `At most ${BULK_MAX} items per call`);
  checkPasswords(model, items);
  const plans: CreatePlan[] = [];
  for (const [i, item] of items.entries()) {
    try {
      plans.push(await planCreate(ctx, model, item));
    } catch (error) {
      if (error instanceof HttpError) throw new HttpError(error.status, `items[${i}]: ${error.message}`);
      throw error;
    }
  }
  const results = await transaction(() => inOrder(plans, (p) => applyCreate(ctx, p)));
  for (const r of results) await finalize(ctx, model, "create", r.id, r.record, null);
  return results.map((r) => redact(ctx, model, structuredClone(r.record)));
}

export async function bulkUpdate(ctx: RequestContext, modelName: string, body: { ids?: (string | number)[]; where?: Where; data?: Data; items?: { id: string | number; data: Data }[] }) {
  const model = getModel(modelName);
  const pairs = body.items ?? (await resolveIds(ctx, model, "update", body)).map((id) => ({ id, data: body.data ?? {} }));
  if (pairs.length > BULK_MAX) throw new HttpError(400, `At most ${BULK_MAX} records per call`);
  checkPasswords(model, pairs.map((p) => p.data));
  const plans: UpdatePlan[] = [];
  for (const p of pairs) plans.push(await planUpdate(ctx, model, p.id, p.data));
  const records = await transaction(() => inOrder(plans, (p) => applyUpdate(ctx, p)));
  for (const [i, p] of plans.entries()) await finalize(ctx, model, "update", p.id, records[i], p.previous);
  return records.map((r) => redact(ctx, model, structuredClone(r)));
}

export async function bulkDelete(ctx: RequestContext, modelName: string, body: { ids?: (string | number)[]; where?: Where }) {
  const model = getModel(modelName);
  const ids = await resolveIds(ctx, model, "delete", body);
  if (ids.length > BULK_MAX) throw new HttpError(400, `At most ${BULK_MAX} records per call`);
  const plans: DeletePlan[] = [];
  for (const id of ids) plans.push(await planDelete(ctx, model, id));
  await transaction(() => inOrder(plans, (p) => applyDelete(ctx, p)));
  for (const p of plans) await finalize(ctx, model, "delete", p.id, null, p.previous);
  return { deleted: ids.length, ids };
}

/* ----------------------------------------------------------------- trash & revisions (panel) */

export async function restoreRecord(ctx: RequestContext, modelName: string, id: string | number) {
  const model = getModel(modelName);
  authorizeWhole(ctx, model.name, "update");
  if (!model.softDelete) throw new HttpError(400, "Model has no soft delete");
  await run(`UPDATE ${q(model.table)} SET "deleted_at" = NULL WHERE ${q(model.primaryKey)} = ?`, [id]);
  const record = await rawRecord(model, id);
  await saveRevision(model, id, "restore", record, ctx);
  await finalize(ctx, model, "update", id, record, null);
  return record;
}

export async function purgeRecord(ctx: RequestContext, modelName: string, id: string | number) {
  const model = getModel(modelName);
  authorizeWhole(ctx, model.name, "delete");
  const previous = await rawRecord(model, id);
  if (!previous) throw new HttpError(404, "Not found");
  try {
    await run(`DELETE FROM ${q(model.table)} WHERE ${q(model.primaryKey)} = ?`, [id]);
  } catch (error) {
    translateSqlError(error);
  }
  await forgetRecord(model, id);
  await saveRevision(model, id, "purge", previous, ctx);
  await cache.invalidateTable(model.table, true);
  await unindexRecord(model, id);
  return { purged: true };
}

export async function listRevisions(modelName: string, id: string | number) {
  return (await getAll(`SELECT * FROM _sr_revisions WHERE model = ? AND record_id = ? ORDER BY id DESC LIMIT 200`, [modelName, String(id)])).map((r) => ({
    ...r,
    snapshot: r.snapshot ? JSON.parse(r.snapshot) : null,
  }));
}

/** Restores the record to a snapshot (re-creating it when it was hard-deleted). */
export async function rollbackRevision(ctx: RequestContext, revisionId: number) {
  const rev = await getOne(`SELECT * FROM _sr_revisions WHERE id = ?`, [revisionId]);
  if (!rev?.snapshot) throw new HttpError(404, "Revision has no snapshot");
  const model = getModel(rev.model);
  authorizeWhole(ctx, model.name, "update");
  const snapshot = JSON.parse(rev.snapshot) as Data;
  const current = await rawRecord(model, rev.record_id);
  const cols = Object.keys(snapshot).filter((c) => c !== model.primaryKey && !model.fields.find((f) => f.name === c && f.type === "virtual"));
  const live = new Set((await database.columns(model.table)).map((c) => c.name));
  const usable = cols.filter((c) => live.has(c));
  const values = usable.map((c) => (c === "updated_at" ? now() : snapshot[c]));
  await transaction(async () => {
    if (current) await saveRevision(model, rev.record_id, "update", current, ctx);
    if (current) await run(`UPDATE ${q(model.table)} SET ${usable.map((c) => `${q(c)} = ?`).join(", ")} WHERE ${q(model.primaryKey)} = ?`, [...values, rev.record_id]);
    else await run(`INSERT INTO ${q(model.table)} (${[model.primaryKey, ...usable].map(q).join(", ")}) VALUES (${[model.primaryKey, ...usable].map(() => "?").join(", ")})`, [snapshot[model.primaryKey], ...values]);
    await saveRevision(model, rev.record_id, "rollback", await rawRecord(model, rev.record_id), ctx);
  });
  const record = await rawRecord(model, rev.record_id);
  await finalize(ctx, model, current ? "update" : "create", rev.record_id, record, current);
  return record;
}

/* ----------------------------------------------------------------- drafts, publishing, review */

function draftModel(modelName: string) {
  const model = getModel(modelName);
  if (!model.drafts) throw new HttpError(400, `Model ${model.name} has no drafts: turn them on in the schema`);
  return model;
}

/** Reads the record for a publishing operation, with the same permission, RLS and lock checks as an update. */
async function editable(ctx: RequestContext, model: ModelDef, id: string | number) {
  const grant = authorize(ctx, model.name, "update");
  const row = await rawRecord(model, id, true);
  if (!row || (model.softDelete && row.deleted_at)) throw new HttpError(404, `${model.name} ${id} not found`);
  if (!await matchesFilter(ctx, model, id, grant.filter)) throw new HttpError(404, `${model.name} ${id} not found`);
  await assertNotLocked(ctx, model.name, id);
  return row;
}

/** Reads a record, changes it with `work` and keeps the revision, all in one: nobody else writes it in between. */
async function change(ctx: RequestContext, model: ModelDef, id: string | number, event: DataEvent, work: (current: Data) => Promise<string | null>) {
  const { current, record } = await transaction(async () => {
    const current = await editable(ctx, model, id);
    const action = await work(current);
    if (action) await saveRevision(model, id, action, current, ctx);
    return { current, record: await rawRecord(model, id) };
  });
  await finalize(ctx, model, event, id, record, current);
  return redact(ctx, model, structuredClone(record));
}

async function setColumns(model: ModelDef, id: string | number, cols: Data) {
  const keys = Object.keys(cols);
  if (model.timestamps) {
    keys.push("updated_at");
    cols.updated_at = now();
  }
  await run(`UPDATE ${q(model.table)} SET ${keys.map((k) => `${q(k)} = ?`).join(", ")} WHERE ${q(model.primaryKey)} = ?`, [...keys.map((k) => cols[k]), id]);
}

/**
 * Saves changes as a draft. A record that was never published is simply updated (nothing is live yet);
 * a published one keeps its live values and stores the changes in _draft (translations in
 * _draft.__translations) until published. Changes still pending after an unpublish stay in _draft
 * too: publish applies it on top, so writing the row directly would bring the older values back.
 */
export async function saveDraft(ctx: RequestContext, modelName: string, id: string | number, input: Data) {
  const model = draftModel(modelName);
  const found = await transaction(() => editable(ctx, model, id));
  if (found._status !== "published" && !found._draft) {
    const { _status, ...rest } = input ?? {};
    return updateRecord(ctx, modelName, id, rest);
  }
  const plan = await planUpdate(ctx, model, id, input ?? {});
  const { updated_at, _status, _published_at, _publish_at, ...cols } = plan.prepared.columns;
  return change(ctx, model, id, "update", async (current) => {
    const previousDraft = (current._draft ?? {}) as Data;
    const draft: Data = { ...previousDraft, ...cols, __links: { ...(previousDraft.__links ?? {}), ...plan.prepared.links } };
    const translations = mergeTranslations(previousDraft.__translations, plan.prepared.translations);
    if (Object.keys(translations).length) draft.__translations = translations;
    await setColumns(model, id, { _draft: draft });
    return "draft";
  });
}

export async function discardDraft(ctx: RequestContext, modelName: string, id: string | number) {
  const model = draftModel(modelName);
  return change(ctx, model, id, "update", async () => {
    await setColumns(model, id, { _draft: null });
    return "discard_draft";
  });
}

/** Publishes now (pending draft changes go live), or schedules it when `at` is in the future. */
export async function publishRecord(ctx: RequestContext, modelName: string, id: string | number, opts: { at?: string | null; due?: boolean } = {}) {
  const model = draftModel(modelName);
  if (!canPublish(ctx, model)) throw new HttpError(403, "Your role cannot publish: submit for review instead");
  if (opts.at) {
    const at = new Date(opts.at);
    if (Number.isNaN(at.getTime())) {
      await transaction(() => editable(ctx, model, id));
      throw new HttpError(400, "at must be a date-time");
    }
    if (at.getTime() > Date.now())
      return change(ctx, model, id, "update", async () => {
        await setColumns(model, id, { _publish_at: at.toISOString() });
        return "schedule";
      });
  }
  const live = new Set((await database.columns(model.table)).map((c) => c.name));
  return change(ctx, model, id, "publish", async (current) => {
    // Another server, or somebody in the panel, was faster than the timer.
    if (opts.due && !(current._publish_at && current._publish_at <= now())) throw new HttpError(409, "Already published");
    const { __links, __translations, ...draftCols } = (current._draft ?? {}) as Data;
    // The schema may have changed since the draft was saved: fields no longer translatable are left out.
    const translatable = new Set(model.i18n.enabled ? model.fields.filter((f) => f.translatable).map((f) => f.name) : []);
    const translations = Object.fromEntries(
      Object.entries((__translations ?? {}) as Prepared["translations"])
        .map(([locale, values]) => [locale, Object.fromEntries(Object.entries(values).filter(([k]) => translatable.has(k)))] as const)
        .filter(([, values]) => Object.keys(values).length),
    );
    const cols: Data = Object.fromEntries(Object.entries(draftCols).filter(([k]) => live.has(k) && k !== model.primaryKey));
    try {
      await setColumns(model, id, { ...cols, _status: "published", _published_at: now(), _publish_at: null, _draft: null });
    } catch (error) {
      translateSqlError(error);
    }
    await writeLinks(model, id, __links ?? {});
    await storeTranslations(model, id, translations);
    return "publish";
  });
}

export async function unpublishRecord(ctx: RequestContext, modelName: string, id: string | number) {
  const model = draftModel(modelName);
  if (!canPublish(ctx, model)) throw new HttpError(403, "Your role cannot unpublish");
  return change(ctx, model, id, "unpublish", async () => {
    await setColumns(model, id, { _status: "draft", _publish_at: null });
    return "unpublish";
  });
}

export async function cancelSchedule(ctx: RequestContext, modelName: string, id: string | number) {
  const model = draftModel(modelName);
  return change(ctx, model, id, "update", async () => {
    await setColumns(model, id, { _publish_at: null });
    return null;
  });
}

/** Review workflow: a draft goes to review, an approver publishes it or sends it back with a note. */
export async function submitForReview(ctx: RequestContext, modelName: string, id: string | number, note?: string) {
  const model = draftModel(modelName);
  return change(ctx, model, id, "update", async (current) => {
    if (current._status === "in_review") throw new HttpError(409, "Already in review");
    if (current._status === "published" && !current._draft) throw new HttpError(409, "Nothing to review: the record is published with no pending changes");
    if (current._status !== "published") await setColumns(model, id, { _status: "in_review" });
    else await setColumns(model, id, { _draft: { ...current._draft, __review: true } });
    if (note?.trim()) await addComment(ctx, model.name, id, note, "review");
    return "submit";
  });
}

export async function requestChanges(ctx: RequestContext, modelName: string, id: string | number, comment: string) {
  const model = draftModel(modelName);
  if (!canPublish(ctx, model)) throw new HttpError(403, "Only approvers can request changes");
  return change(ctx, model, id, "update", async (current) => {
    if (!String(comment ?? "").trim()) throw new HttpError(400, "Say what needs to change");
    if (current._status === "in_review") await setColumns(model, id, { _status: "draft" });
    else if (current._draft?.__review) {
      const { __review, ...draft } = current._draft;
      await setColumns(model, id, { _draft: draft });
    } else throw new HttpError(409, "The record is not in review");
    await addComment(ctx, model.name, id, comment, "review");
    return "changes_requested";
  });
}

/** Publishes every record whose scheduled time has come. Run by a timer. */
export async function runScheduledPublishing() {
  let published = 0;
  for (const model of listModels().filter((m) => m.drafts)) {
    const due = await getAll(`SELECT ${q(model.primaryKey)} AS id FROM ${q(model.table)} WHERE "_publish_at" IS NOT NULL AND "_publish_at" <= ? LIMIT 200`, [now()]);
    for (const { id } of due) {
      try {
        await publishRecord(SYSTEM_CTX, model.name, id, { due: true });
        published++;
      } catch (error) {
        if ((error as Error).message === "Already published") continue;
        console.error(`[stingray] scheduled publish ${model.name} #${id}:`, (error as Error).message);
        await run(`UPDATE ${q(model.table)} SET "_publish_at" = NULL WHERE ${q(model.primaryKey)} = ?`, [id]);
      }
    }
  }
  return published;
}

/* ----------------------------------------------------------------- singletons */

export async function singletonId(model: ModelDef) {
  return (await getOne<{ id: any }>(`SELECT ${q(model.primaryKey)} AS id FROM ${q(model.table)}${model.softDelete ? ` WHERE "deleted_at" IS NULL` : ""} ORDER BY ${q(model.primaryKey)} LIMIT 1`))?.id ?? null;
}

/** Creates the singleton's record the first time, updates it afterwards. */
export async function upsertSingleton(ctx: RequestContext, modelName: string, input: Data) {
  const model = getModel(modelName);
  if (!model.singleton) throw new HttpError(400, `${model.name} is not a singleton`);
  const id = await singletonId(model);
  return id === null ? await createRecord(ctx, modelName, input) : await updateRecord(ctx, modelName, id, input);
}

export { decodeRow };
