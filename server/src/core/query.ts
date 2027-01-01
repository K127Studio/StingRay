import { currentDatabase, database, getAll, getOne, q } from "../lib/db/index.js";
import type { TextIndex } from "../lib/db/types.js";
import { cache, hashPayload, tableTag } from "./cache.js";
import { isTimeDependent, loadDependencies, tablesReadBy } from "./dependencies.js";
import { runAfter, runBefore } from "./hooks.js";
import { authorize, isEditor, seesDrafts, stripFields, type Grant, type Where } from "./permissions.js";
import { fieldOf, getModel, isNullable, physicalColumns, relationOf } from "./registry.js";
import { effectivePagination } from "./pagination.js";
import { NO_PLAN, plan, type Point, type Start } from "./planner.js";
import { richTextToHtml } from "./richtext.js";
import { noteAnswer, openSets, pageOf, type SetFilter } from "./sets.js";
import { searchClause } from "./search.js";
import { textIndexOf } from "./textindex.js";
import { HttpError, type CountMode, type ModelDef, type PaginationMode, type RelationDef, type RequestContext } from "./types.js";

export type OrderBy = Record<string, "asc" | "desc"> | Array<Record<string, "asc" | "desc">>;

export interface QueryPayload {
  where?: Where;
  select?: string[];
  orderBy?: OrderBy;
  include?: Record<string, boolean | QueryPayload>;
  limit?: number;
  offset?: number;
  cursor?: string | null;
  /** Ask for meta.total when the model counts "onRequest". */
  count?: boolean;
  /** Fields and relations to count by: how many of the records found have each value (meta.facets). */
  facets?: string[];
  locale?: string;
  withDeleted?: boolean;
  onlyDeleted?: boolean;
  /** Full-text search (models with search on): every word must appear, prefixes match. */
  search?: string;
  /** Rich text fields as their JSON document (default) or as sanitized HTML. */
  richText?: "json" | "html";
}

export interface FacetValue {
  /** Of the field, or the key of the related record. */
  value: any;
  count: number;
}

export interface QueryResult {
  data: Record<string, any>[];
  meta: {
    total?: number;
    /** By name, as asked: the most frequent values first, at most 100. */
    facets?: Record<string, FacetValue[]>;
    limit: number;
    offset?: number;
    nextCursor?: string | null;
    hasMore: boolean;
    cached?: boolean;
    /** The limits applied to this request after the request → model → global cascade. */
    pagination?: { defaultLimit: number; maxLimit: number; includeLimit: number; mode: PaginationMode; countTotal: CountMode };
    /** Present when the requested limit was above maxLimit and got lowered. */
    limitCapped?: { requested: number; applied: number };
    /** Include paths (e.g. "posts.tags") whose lists were cut at includeLimit for at least one record. */
    truncatedIncludes?: string[];
  };
}

/* ----------------------------------------------------------------- what an answer depends on */

/** The tables read while an answer for the cache is built, and whether it also depends on the current time. */
interface Reads {
  tables: Set<string>;
  timed: boolean;
}

function noteTable(reads: Reads | null, table: string, grant?: Grant) {
  reads?.tables.add(table);
  if (reads && grant?.timeScoped) reads.timed = true;
}
function noteExpression(reads: Reads | null, expression: string) {
  if (!reads) return;
  for (const t of tablesReadBy(expression)) reads.tables.add(t);
  if (isTimeDependent(expression)) reads.timed = true;
}

/** Seconds an answer that changes by itself as time passes may stay in the cache. */
const TIMED_TTL = 60;

/**
 * Almost every record is live and published, so an index on those columns finds nothing faster, yet the database could
 * prefer it to the one on what is asked (the trash and the scheduler still use it).
 */
const isLive = (alias: string) => `${database.sql.common(`${alias}."deleted_at"`)} IS NULL`;
const isPublished = (alias: string) => `${database.sql.common(`${alias}."_status"`)} = 'published'`;

/* ----------------------------------------------------------------- where compiler */

type TextCondition = Awaited<ReturnType<typeof database.textCondition>>;

interface Compiler {
  params: unknown[];
  aliasCounter: number;
  ctx: RequestContext;
  reads: Reads | null;
  /** The relations to start from, chosen by the planner: a list of keys instead of a question for each record. */
  starts: Start | null;
  /** What the database said, by question. */
  answers: Map<string, unknown>;
  /** What to ask it before compiling again. */
  asked: Map<string, () => Promise<unknown>>;
}

/**
 * Turns a filter into SQL. That part never waits: when it needs an answer from the database it writes down the question
 * and goes on, then is done again with the answers. Most queries ask nothing.
 */
async function compiled<T>(ctx: RequestContext, reads: Reads | null, build: (c: Compiler) => T, starts: Start | null = null): Promise<{ built: T; params: unknown[] }> {
  const answers: Compiler["answers"] = new Map();
  for (;;) {
    const c: Compiler = { params: [], aliasCounter: 0, ctx, reads, starts, answers, asked: new Map() };
    const built = build(c);
    if (!c.asked.size) return { built, params: c.params };
    for (const [key, ask] of c.asked) answers.set(key, await ask());
  }
}

function textCondition(c: Compiler, model: ModelDef, field: string, text: string): TextCondition {
  const index = textIndexOf(model, field);
  if (!index) return null;
  const key = JSON.stringify([index.table, field, text]);
  if (!c.answers.has(key)) c.asked.set(key, () => database.textCondition(index, text));
  return (c.answers.get(key) as TextCondition) ?? null;
}

/** Columns that hold numbers. */
function isNumeric(model: ModelDef, name: string) {
  const field = fieldOf(model, name);
  if (field) return ["integer", "float", "boolean", "media"].includes(field.type);
  if (name === model.primaryKey) return model.primaryKeyType !== "TEXT";
  const rel = model.relations.find((r) => r.type === "belongsTo" && r.foreignKey === name);
  return !!rel && getModel(rel.target!).primaryKeyType !== "TEXT";
}
/** The key of a record, as a value for a query: an address may ask for "abc" where keys are numbers, and there is none. */
export const keyParam = (model: ModelDef, id: unknown) => (database.sql.strict && model.primaryKeyType !== "TEXT" && !/^-?\d{1,18}$/.test(String(id)) ? null : id);

const OPS = new Set(["_eq", "_neq", "_gt", "_gte", "_lt", "_lte", "_in", "_nin", "_contains", "_ncontains", "_startsWith", "_endsWith", "_like", "_null", "_between"]);

function columnExpr(reads: Reads | null, model: ModelDef, alias: string, name: string, grant?: Grant): string {
  if (grant?.hidden.includes(name)) throw new HttpError(403, `Field "${name}" is not readable`);
  const field = fieldOf(model, name);
  if (field?.type === "virtual") {
    noteExpression(reads, field.expression!);
    return `(${field.expression})`;
  }
  if (!physicalColumns(model).includes(name)) throw new HttpError(400, `Unknown field "${name}" on ${model.name}`);
  return `${alias}.${q(name)}`;
}

function coerce(model: ModelDef, name: string, value: unknown) {
  const field = fieldOf(model, name);
  if (field?.type === "boolean" && typeof value === "boolean") return value ? 1 : 0;
  return value;
}

const likeEscape = (s: string) => String(s).replace(/[\\%_]/g, (m) => `\\${m}`);

function compileOps(model: ModelDef, name: string, alias: string, col: string, ops: Record<string, any>, c: Compiler): string {
  const parts: string[] = [];
  // Where a number is compared with a text that is none, nothing matches (some databases say so, others refuse to answer).
  const strict = database.sql.strict && isNumeric(model, name);
  const isJson = ["json", "component", "richtext"].includes(fieldOf(model, name)?.type ?? "");
  for (const [op, raw] of Object.entries(ops)) {
    if (!OPS.has(op)) throw new HttpError(400, `Unknown operator "${op}" on "${name}"`);
    let v = Array.isArray(raw) ? raw.map((x) => coerce(model, name, x)) : coerce(model, name, raw);
    const p = (value: unknown) => {
      c.params.push(value);
      return strict && value !== null && !Number.isSafeInteger(Number(value)) ? "CAST(? AS DOUBLE PRECISION)" : "?";
    };
    if (strict && !["_contains", "_ncontains", "_startsWith", "_endsWith", "_like", "_null"].includes(op)) {
      const isNumber = (x: unknown) => x === null || (x !== "" && Number.isFinite(Number(x)));
      if (op === "_in" || op === "_nin") v = Array.isArray(v) ? v.filter(isNumber) : v;
      else if (![v].flat().every(isNumber)) {
        parts.push(op === "_neq" ? "TRUE" : "FALSE");
        continue;
      }
    }
    const like = (before: string, after: string) => {
      p(`${before}${likeEscape(String(v))}${after}`);
      const exact = database.sql.like(col);
      const index = textCondition(c, model, name, String(v));
      parts.push(index ? `(${exact} AND ${index.where(alias)})` : exact);
      if (index) p(index.param);
    };
    switch (op) {
      case "_eq":
        parts.push(v === null ? `${col} IS NULL` : `${col} = ${p(v)}`);
        break;
      case "_neq":
        parts.push(v === null ? `${col} IS NOT NULL` : `(${col} != ${p(v)} OR ${col} IS NULL)`);
        break;
      case "_gt":
        parts.push(`${col} > ${p(v)}`);
        break;
      case "_gte":
        parts.push(`${col} >= ${p(v)}`);
        break;
      case "_lt":
        parts.push(`${col} < ${p(v)}`);
        break;
      case "_lte":
        parts.push(`${col} <= ${p(v)}`);
        break;
      case "_in":
      case "_nin": {
        if (!Array.isArray(v)) throw new HttpError(400, `${op} on "${name}" needs an array`);
        if (!v.length) {
          parts.push(op === "_in" ? "FALSE" : "TRUE");
          break;
        }
        parts.push(`${col} ${op === "_in" ? "IN" : "NOT IN"} (${v.map((x) => p(x)).join(", ")})`);
        break;
      }
      case "_contains":
      case "_ncontains": {
        const neg = op === "_ncontains" ? "NOT " : "";
        if (isJson && typeof v !== "string") {
          p(v);
          parts.push(neg + database.sql.jsonHas(col));
        } else if (!neg) like("%", "%");
        else {
          p(`%${likeEscape(String(v))}%`);
          parts.push(`NOT (${database.sql.like(col)})`);
        }
        break;
      }
      case "_startsWith":
        like("", "%");
        break;
      case "_endsWith":
        like("%", "");
        break;
      case "_like":
        p(v);
        parts.push(database.sql.like(col, false));
        break;
      case "_null":
        parts.push(v ? `${col} IS NULL` : `${col} IS NOT NULL`);
        break;
      case "_between":
        if (!Array.isArray(v) || v.length !== 2) throw new HttpError(400, `_between on "${name}" needs [min, max]`);
        parts.push(`${col} BETWEEN ${p(v[0])} AND ${p(v[1])}`);
        break;
    }
  }
  return parts.length ? parts.join(" AND ") : "TRUE";
}

const isOpObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => k.startsWith("_"));

/** What a filter on a relation asks for; `_some` and `_none` say how many. */
function relationFilter(sub: Where): { mode: "some" | "none"; inner: Where } {
  if (!sub || !("_some" in sub || "_none" in sub)) return { mode: "some", inner: sub };
  return { mode: "_none" in sub ? "none" : "some", inner: (sub._none ?? sub._some) as Where };
}

/** The records at the other end of a relation that the filter wants: where they are, and how they are tied to `model`. */
function related(model: ModelDef, rel: RelationDef, inner: Where, c: Compiler) {
  const { ctx } = c;
  if (rel.type === "morphTo") throw new HttpError(400, `Filtering through polymorphic relation "${rel.name}" is not supported`);
  const target = getModel(rel.target!);
  const tgrant = authorize(ctx, target.name, "read");
  noteTable(c.reads, target.table, tgrant);
  if (rel.type === "manyToMany") noteTable(c.reads, rel.through!);
  const a = `t${++c.aliasCounter}`;
  const j = `j${c.aliasCounter}`;
  const conds = [compileWhere(target, inner ?? {}, a, c, tgrant)];
  if (tgrant.filter) conds.push(compileWhere(target, tgrant.filter, a, c));
  if (target.softDelete) conds.push(isLive(a));
  if (target.drafts && !seesDrafts(ctx, target.name)) conds.push(isPublished(a));
  const where = conds.join(" AND ");
  const own = `${q(target.table)} ${a}`;
  // `key`: the column there that says which record of the model; `column`: the one here with the same value.
  if (rel.type === "belongsTo")
    return { from: own, where, key: `${a}.${q(target.primaryKey)}`, column: rel.foreignKey!, links: `${own} JOIN ${q(model.table)} ${j} ON ${j}.${q(rel.foreignKey!)} = ${a}.${q(target.primaryKey)}` };
  if (rel.type !== "manyToMany") return { from: own, where, key: `${a}.${q(rel.foreignKey!)}`, column: model.primaryKey, links: own };
  const from = `${q(rel.through!)} ${j} JOIN ${own} ON ${a}.${q(target.primaryKey)} = ${j}.${q(rel.otherKey!)}`;
  return { from, where, key: `${j}.${q(rel.foreignKey!)}`, column: model.primaryKey, links: from };
}

function relationExists(model: ModelDef, alias: string, rel: RelationDef, sub: Where, c: Compiler, isStart: boolean): string {
  const { mode, inner } = relationFilter(sub);
  const { from, where, key, column } = related(model, rel, inner, c);
  if (isStart) return database.sql.among(`${alias}.${q(column)}`, `SELECT ${key} FROM ${from} WHERE ${where}`);
  return `${mode === "none" ? "NOT " : ""}EXISTS (SELECT 1 FROM ${from} WHERE ${key} = ${alias}.${q(column)} AND ${where})`;
}

/** The relations a search could start from: what is found is always among their records. */
function startsOf(model: ModelDef, where: Where | undefined): Start[] {
  if (!where || typeof where !== "object") return [];
  return Object.entries(where).flatMap(([key, value]): Start[] => {
    if (key === "_and") return Array.isArray(value) ? value.flatMap((w) => startsOf(model, w)) : [];
    if (key === "_or") {
      // All the sides, or what matches only the one left out would be missing.
      const sides = Array.isArray(value) ? value.map((w) => startsOf(model, w)[0]) : [];
      return sides.length && sides.every(Boolean) ? [sides.flat()] : [];
    }
    const rel = value === undefined ? null : relationOf(model, key);
    return rel && rel.type !== "morphTo" && relationFilter(value).mode === "some" ? [[{ holder: where, relation: key }]] : [];
  });
}

/** One row for each record that a relation of the filter leads to. */
const linksOf = (ctx: RequestContext, model: ModelDef) => async ({ holder, relation }: Point) => {
  const { inner } = relationFilter((holder as Record<string, Where>)[relation]);
  const { built, params } = await compiled(ctx, null, (c) => related(model, relationOf(model, relation)!, inner, c));
  return { sql: `SELECT 1 FROM ${built.links} WHERE ${built.where}`, params };
};

export function compileWhere(model: ModelDef, where: Where | undefined, alias: string, c: Compiler, grant?: Grant): string {
  if (!where || typeof where !== "object") return "TRUE";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (key === "_and" || key === "_or") {
      if (!Array.isArray(value)) throw new HttpError(400, `${key} needs an array`);
      if (!value.length) {
        parts.push(key === "_and" ? "TRUE" : "FALSE");
        continue;
      }
      parts.push(`(${value.map((w) => compileWhere(model, w, alias, c, grant)).join(key === "_and" ? " AND " : " OR ")})`);
      continue;
    }
    if (key === "_not") {
      parts.push(`NOT (${compileWhere(model, value, alias, c, grant)})`);
      continue;
    }
    const rel = relationOf(model, key);
    if (rel) {
      parts.push(relationExists(model, alias, rel, value, c, !!c.starts?.some((p) => p.holder === where && p.relation === key)));
      continue;
    }
    const col = columnExpr(c.reads, model, alias, key, grant);
    if (isOpObject(value)) parts.push(compileOps(model, key, alias, col, value, c));
    else if (value === null) parts.push(`${col} IS NULL`);
    else parts.push(compileOps(model, key, alias, col, { _eq: value }, c));
  }
  return parts.length ? parts.join(" AND ") : "TRUE";
}

/* ----------------------------------------------------------------- rows */

export function decodeRow(model: ModelDef, row: Record<string, any>) {
  for (const f of model.fields) {
    if (!(f.name in row)) continue;
    // Not even the hash leaves the database: no answer, revision, webhook or export ever has it.
    if (f.type === "password") {
      delete row[f.name];
      continue;
    }
    const v = row[f.name];
    if (v === null || v === undefined) continue;
    if (f.type === "boolean") row[f.name] = v === 1 || v === true;
    else if (f.type === "json" || f.type === "component" || f.type === "richtext") {
      if (typeof v === "string") {
        try {
          row[f.name] = JSON.parse(v);
        } catch {
          /* keep raw */
        }
      }
    }
  }
  if (model.drafts && typeof row._draft === "string") {
    try {
      row._draft = JSON.parse(row._draft);
    } catch {
      row._draft = null;
    }
  }
  return row;
}

/** Rich text as HTML when the request asks for it (also inside a pending _draft). */
function renderRichText(model: ModelDef, rows: Record<string, any>[], mode?: string) {
  if (mode !== "html") return;
  const fields = model.fields.filter((f) => f.type === "richtext").map((f) => f.name);
  if (!fields.length) return;
  for (const row of rows) {
    for (const name of fields) {
      if (row[name] && typeof row[name] === "object") row[name] = richTextToHtml(row[name]);
      if (row._draft?.[name] && typeof row._draft[name] === "object") row._draft[name] = richTextToHtml(row._draft[name]);
    }
  }
}

function normalizeOrder(order: OrderBy | undefined): [string, "asc" | "desc"][] {
  if (!order) return [];
  const list = Array.isArray(order) ? order : [order];
  const out: [string, "asc" | "desc"][] = [];
  for (const item of list) for (const [k, d] of Object.entries(item)) out.push([k, String(d).toLowerCase() === "desc" ? "desc" : "asc"]);
  return out;
}

const encodeCursor = (values: unknown[]) => Buffer.from(JSON.stringify(values)).toString("base64url");
function decodeCursor(cursor: string): unknown[] {
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (!Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, "Invalid cursor");
  }
}

async function applyTranslations(model: ModelDef, rows: Record<string, any>[], locale?: string) {
  if (!model.i18n.enabled || !locale || locale === model.i18n.defaultLocale || !rows.length) return;
  const ids = [...new Set(rows.map((r) => String(r[model.primaryKey])))];
  const translations = await getAll<{ record_id: string; data: string }>(
    `SELECT record_id, data FROM _sr_translations WHERE model = ? AND locale = ? AND record_id IN (${ids.map(() => "?").join(",")})`,
    [model.name, locale, ...ids],
  );
  const byId = new Map(translations.map((t) => [t.record_id, JSON.parse(t.data)]));
  const translatable = model.fields.filter((f) => f.translatable).map((f) => f.name);
  for (const row of rows) {
    const t = byId.get(String(row[model.primaryKey]));
    row._locale = t ? locale : model.i18n.defaultLocale;
    if (!t) continue;
    for (const name of translatable) if (name in row && t[name] !== undefined && t[name] !== null && t[name] !== "") row[name] = t[name];
  }
}

/* ----------------------------------------------------------------- facets, and filters as sets */

const FACET_VALUES = 100;
const MOST_FACETS = 20;
const FACET_TYPES = new Set(["string", "integer", "float", "boolean", "datetime", "date", "enum", "uuid"]);

/** Where the values of a facet are: the column, and what is joined to have it. Checks that they may be read. */
function facetSource(model: ModelDef, name: string, c: Compiler, grant: Grant) {
  const rel = relationOf(model, name);
  if (rel) {
    if (rel.type === "belongsTo" && grant.hidden.includes(rel.foreignKey!)) throw new HttpError(403, `Field "${rel.foreignKey}" is not readable`);
    if (rel.type !== "belongsTo" && rel.type !== "manyToMany") throw new HttpError(400, `Facet "${name}": only fields, belongsTo and manyToMany relations can be counted`);
    const { from, where, key, column } = related(model, rel, {}, c);
    // The last table joined is the related one: its key is the value.
    return { value: `t${c.aliasCounter}.${q(getModel(rel.target!).primaryKey)}`, join: ` JOIN ${rel.type === "belongsTo" ? from : `(${from})`} ON ${key} = t0.${q(column)}`, where, distinct: rel.type === "manyToMany" };
  }
  const column = columnExpr(c.reads, model, "t0", name, grant);
  if (name !== model.primaryKey && !FACET_TYPES.has(fieldOf(model, name)?.type ?? "integer")) throw new HttpError(400, `Facet "${name}": a field of this type cannot be counted`);
  const isText = ["string", "enum", "uuid", "datetime", "date"].includes(fieldOf(model, name)?.type ?? "");
  // Joined to nothing, a text is compared as it is, capitals included.
  return { value: isText ? `(${column} || '')` : column, join: "", where: `${column} IS NOT NULL`, distinct: false };
}

/** Questions that take the database longer than this are worth keeping their filters in memory. */
const HEAVY_MS = 3;
/**
 * How sure it is that a question is one of those: each slow answer adds to it and each quick one takes away, so that a
 * moment in which the computer was busy does not count. Answers from sets take away a little too: now and then the
 * database is asked again.
 */
const HEAVY = 10, SLOW_ADDS = 5.5, QUICK_TAKES = 1, SETS_TAKE = 0.02;
const weights = new Map<string, number>();
function weigh(shape: string, change: number) {
  const weight = Math.min(HEAVY * 2, (weights.get(shape) ?? 0) + change);
  if (weight <= 0) return void weights.delete(shape);
  if (weights.size >= 2000) weights.clear();
  weights.set(shape, weight);
}

/** The filter as conditions to cross. Each has its own SQL, made as for any other question. Null: it cannot be kept. */
async function asSets(ctx: RequestContext, model: ModelDef, where: Where | undefined, id: string): Promise<SetFilter | null> {
  const parts: SetFilter[] = [];
  for (const [key, value] of Object.entries(where ?? {})) {
    if (value === undefined) continue;
    if ((key === "_and" || key === "_or") && value.length) {
      const list: SetFilter[] = [];
      for (const w of value) {
        const part = await asSets(ctx, model, w, id);
        if (!part) return null;
        list.push(part);
      }
      parts.push(key === "_and" ? { and: list } : { or: list });
      continue;
    }
    const only = { [key]: value };
    const reads: Reads = { tables: new Set([model.table]), timed: false };
    const { built, params } = await compiled(ctx, reads, (c) => compileWhere(model, only, "t0", c), startsOf(model, only)[0] ?? null);
    if (reads.timed) return null;
    parts.push(leaf(model, built, params, [...reads.tables], id));
  }
  return parts.length === 1 ? parts[0] : { and: parts.length ? parts : [leaf(model, "TRUE", [], [model.table], id)] };
}
const leaf = (model: ModelDef, sql: string, params: unknown[], tables: string[], id: string): SetFilter => ({ leaf: { sql: `SELECT t0.${id} AS id FROM ${q(model.table)} t0 WHERE ${sql}`, params, tables } });

interface Crossing {
  /** The filter of the request and of the role, and the other conditions as SQL. */
  wheres: (Where | undefined)[];
  conds: string[];
  /** As in an ORDER BY. */
  order: string;
  skip: number;
  take: number;
  facets: string[];
}

/** The same answer as the database would give, from sets kept in memory. Null when they are not ready or not possible. */
async function crossSets(ctx: RequestContext, model: ModelDef, grant: Grant, { wheres, conds, order, skip, take, facets }: Crossing) {
  const id = currentDatabase().rowSets?.id;
  if (!id || grant.timeScoped) return null;
  await loadDependencies();
  const parts: SetFilter[] = conds.map((sql) => leaf(model, sql, [], [model.table], id));
  for (const where of wheres) {
    const part = await asSets(ctx, model, where, id);
    if (!part) return null;
    parts.push(part);
  }
  const sources: { name: string; sql: string; params: unknown[]; tables: string[] }[] = [];
  for (const name of facets) {
    const reads: Reads = { tables: new Set([model.table]), timed: false };
    const { built, params } = await compiled(ctx, reads, (c) => facetSource(model, name, c, grant));
    if (reads.timed) return null;
    sources.push({ name, params, tables: [...reads.tables], sql: `SELECT ${built.value} AS value, t0.${id} AS id FROM ${q(model.table)} t0${built.join} WHERE ${built.where} ORDER BY value` });
  }
  const filter: SetFilter = { and: parts };
  const tables = new Set([model.table, ...sources.flatMap((s) => s.tables)]);
  const visit = (f: SetFilter) => void ("leaf" in f ? f.leaf.tables.forEach((t) => tables.add(t)) : ("and" in f ? f.and : f.or).forEach(visit));
  visit(filter);

  const sets = await openSets([...tables]);
  if (!sets) return null;
  // From here on nothing waits: everything is of the same moment.
  const found = sets.of(filter);
  const places = sets.order(`SELECT t0.${id} AS id FROM ${q(model.table)} t0 ORDER BY ${order}`, model.table);
  const values = sources.map((s) => sets.values(s.sql, s.params, s.tables));
  if (sets.missing || !found || !places) return null;
  const counted = Object.fromEntries(
    sources.map(({ name }, i) => [
      name,
      values[i]!
        .map(({ value, set }) => ({ value, count: found.shares(set) }))
        .filter((v) => v.count > 0)
        // The same number: as they come from the database, in order of value.
        .sort((a, b) => b.count - a.count)
        .slice(0, FACET_VALUES),
    ]),
  );
  return { ids: pageOf(found, places, skip, take), total: found.size, facets: counted, id };
}

/* ----------------------------------------------------------------- core select */

interface SelectOptions {
  /** Extra columns that must be present (foreign keys for grouping), stripped if not requested. */
  required?: string[];
  /** Skip pagination (used for relation batches). */
  unbounded?: boolean;
  skipCount?: boolean;
  /** Where to write down what the answer depends on. */
  reads?: Reads | null;
  /** The first rows of each parent (used for to-many relations), one parent after the other. */
  perParent?: PerParent;
}

interface PerParent {
  keys: unknown[];
  /** The column that holds the parent's key: in the table itself, or in the link table. */
  foreignKey: string;
  through?: { table: string; otherKey: string };
  start: number;
  limit: number;
  /** Filled in: how many rows each parent got, and whether it has more. */
  found: { rows: number; more: boolean }[];
}

async function selectRows(ctx: RequestContext, model: ModelDef, payload: QueryPayload, opts: SelectOptions = {}): Promise<QueryResult> {
  const reads = opts.reads ?? null;
  const baseGrant = authorize(ctx, model.name, "read");
  noteTable(reads, model.table, baseGrant);
  // Pending draft changes are only for those who may see drafts.
  const drafts = !model.drafts || seesDrafts(ctx, model.name);
  const grant: Grant = !drafts ? { ...baseGrant, hidden: [...baseGrant.hidden, "_draft"] } : baseGrant;
  const alias = "t0";

  // Projection
  const physical = physicalColumns(model);
  const virtuals = model.fields.filter((f) => f.type === "virtual").map((f) => f.name);
  const allowed = [...physical, ...virtuals].filter((n) => !grant.hidden.includes(n));
  let requested = payload.select?.length ? payload.select : allowed;
  for (const name of requested) {
    if (!physical.includes(name) && !virtuals.includes(name)) throw new HttpError(400, `Unknown field "${name}" in select`);
    if (grant.hidden.includes(name)) throw new HttpError(403, `Field "${name}" is not readable`);
  }
  requested = [...new Set(requested)];
  const needed = new Set([model.primaryKey, ...requested, ...(opts.required ?? [])]);
  for (const relName of Object.keys(payload.include ?? {})) {
    const rel = relationOf(model, relName);
    if (rel?.type === "belongsTo") needed.add(rel.foreignKey!);
    if (rel?.type === "morphTo") needed.add(`${rel.name}_type`).add(`${rel.name}_id`);
  }
  const cols = [...needed].map((n) => {
    const f = fieldOf(model, n);
    if (f?.type === "virtual") noteExpression(reads, f.expression!);
    return f?.type === "virtual" ? `(${f.expression}) AS ${q(n)}` : `${alias}.${q(n)}`;
  });

  // Filters: the conditions that do not depend on where the search starts
  const conds: string[] = [];
  if (model.softDelete) {
    const canSeeTrash = isEditor(ctx, model.name);
    if (payload.onlyDeleted && canSeeTrash) conds.push(`${alias}."deleted_at" IS NOT NULL`);
    else if (!(payload.withDeleted && canSeeTrash)) conds.push(isLive(alias));
  }
  // Drafts and records in review exist only for editors; everyone else reads published content.
  if (!drafts) conds.push(isPublished(alias));
  const searchParams: unknown[] = [];
  let rank: { sql: string; param: string } | null = null;
  if (payload.search !== undefined && payload.search !== null && String(payload.search).trim()) {
    if (!model.search.enabled) throw new HttpError(400, `Full-text search is off for ${model.name}: turn it on in the schema`);
    const sc = searchClause(model, alias, String(payload.search), grant.hidden);
    if (sc?.param) {
      conds.push(sc.where);
      searchParams.push(sc.param);
      rank = { sql: sc.rank, param: sc.param };
    } else if (sc) conds.push(sc.where);
  }
  const filtered = async (starts: Start | null) => {
    const { built, params } = await compiled(ctx, reads, (c) => {
      const list = [compileWhere(model, payload.where, alias, c, grant)];
      if (grant.filter) list.push(compileWhere(model, grant.filter, alias, c));
      return list;
    }, starts);
    return { sql: [...built, ...conds].join(" AND "), params: [...params, ...searchParams] };
  };

  const pg = effectivePagination(model);

  // Ordering (pk always last, so pages are stable); the model's defaultOrder applies when the request has none.
  const order = normalizeOrder(payload.orderBy);
  if (!order.length && pg.defaultOrder) order.push([pg.defaultOrder.field, pg.defaultOrder.direction]);
  for (const [name] of order) columnExpr(reads, model, alias, name, grant);
  if (!order.some(([n]) => n === model.primaryKey)) order.push([model.primaryKey, order[0]?.[1] ?? "asc"]);
  const orderExpr = (n: string) => {
    const f = fieldOf(model, n);
    return f?.type === "virtual" ? `(${f.expression})` : `${alias}.${q(n)}`;
  };
  let orderSql = order.map(([n, d]) => database.sql.order(orderExpr(n), d, isNullable(model, n))).join(", ");
  const orderParams: unknown[] = [];

  if (!opts.unbounded) {
    if (pg.mode === "offset" && payload.cursor !== undefined) throw new HttpError(400, `${model.name} uses offset pagination: cursor is not allowed`);
    if (pg.mode === "cursor" && Number(payload.offset ?? 0) > 0) throw new HttpError(400, `${model.name} uses cursor pagination: pass cursor (null for the first page) instead of offset`);
  }
  const requestedLimit = payload.limit === undefined || payload.limit === null ? undefined : Number(payload.limit) || pg.defaultLimit;
  const limit = opts.unbounded ? -1 : Math.min(Math.max(requestedLimit ?? pg.defaultLimit, 1), pg.maxLimit);
  const pageParams: unknown[] = [];
  let cursorSql = "";
  const useCursor = !opts.unbounded && (payload.cursor !== undefined || pg.mode === "cursor");
  if (useCursor && payload.cursor) {
    const values = decodeCursor(payload.cursor);
    if (values.length !== order.length) throw new HttpError(400, "Cursor does not match orderBy");
    const ors: string[] = [];
    for (let i = 0; i < order.length; i++) {
      const ands: string[] = [];
      for (let j = 0; j < i; j++) {
        ands.push(`${orderExpr(order[j][0])} = ?`);
        pageParams.push(values[j]);
      }
      ands.push(`${orderExpr(order[i][0])} ${order[i][1] === "asc" ? ">" : "<"} ?`);
      pageParams.push(values[i]);
      ors.push(`(${ands.join(" AND ")})`);
    }
    cursorSql = ` AND (${ors.join(" OR ")})`;
  }
  const offset = useCursor || opts.unbounded ? 0 : Math.max(Number(payload.offset ?? 0) || 0, 0);
  const wantCount = !opts.unbounded && !opts.skipCount && (pg.countTotal === "always" || (pg.countTotal === "onRequest" && payload.count === true));

  // Where to start from. Everything in the filter is checked first: nobody counts what they may not read.
  let page = await filtered(null);
  if (payload.facets !== undefined && !(Array.isArray(payload.facets) && payload.facets.every((f) => typeof f === "string"))) throw new HttpError(400, "facets needs a list of names");
  const facets = opts.unbounded || opts.perParent ? [] : [...new Set(payload.facets ?? [])];
  if (facets.length > MOST_FACETS) throw new HttpError(400, `Too many facets: ${facets.length} (max ${MOST_FACETS})`);
  const facetSql: { name: string; sql: string; params: unknown[] }[] = [];
  for (const name of facets) {
    const { built, params } = await compiled(ctx, reads, (c) => {
      const list = [compileWhere(model, payload.where, alias, c, grant)];
      if (grant.filter) list.push(compileWhere(model, grant.filter, alias, c));
      const source = facetSource(model, name, c, grant);
      return { source, where: [...list, source.where, ...conds] };
    });
    // The search comes last, like its parameter.
    facetSql.push({
      name,
      params: [...params, ...searchParams],
      sql: `SELECT ${built.source.value} AS value, COUNT(${built.source.distinct ? `DISTINCT t0.${q(model.primaryKey)}` : "*"}) AS n FROM ${q(model.table)} t0${built.source.join} WHERE ${built.where.join(" AND ")} GROUP BY ${built.source.value} ORDER BY n DESC, value LIMIT ${FACET_VALUES}`,
    });
  }
  const inOrder = page;
  // Not for the records of each parent: those are few already, and it would start again for every one.
  const starts = opts.unbounded || opts.perParent ? [] : [...startsOf(model, payload.where), ...startsOf(model, grant.filter)];
  const sortedBy = fieldOf(model, order[0][0])?.type === "virtual" ? null : order[0][0];
  const shape = `${model.name} ${page.sql} ${orderSql} ${wantCount} ${facets} ${offset ? String(offset).length : 0}`;
  const canCross = !opts.unbounded && !opts.perParent && !cursorSql && !rank && !searchParams.length && !payload.search && !order.some(([n]) => fieldOf(model, n)?.type === "virtual");
  const crossed = canCross && (weights.get(shape) ?? 0) >= HEAVY ? await crossSets(ctx, model, grant, { wheres: [payload.where, grant.filter], conds, order: orderSql, skip: offset, take: limit + 1, facets }) : null;
  const chosen = starts.length && !crossed ? await plan({ table: model.table, need: offset + limit + 1, order: sortedBy, total: wantCount, starts }, linksOf(ctx, model)) : NO_PLAN;
  if (chosen.page) {
    page = await filtered(chosen.page);
    orderSql = order.map(([n, d]) => database.sql.order(database.sql.sortLater(orderExpr(n)), d, isNullable(model, n))).join(", ");
  }
  // A search with no explicit order lists the best matches first (offset pages only: rank is not a cursor key).
  if (rank && !payload.orderBy && !useCursor) {
    orderSql = `${rank.sql} ASC, ${orderSql}`;
    orderParams.push(rank.param);
  }

  /** One short query per parent, prepared once: it stops at the limit instead of reading every child to throw most away. */
  async function rowsPerParent({ keys, foreignKey, through, start, limit, found }: PerParent) {
    // The parent's links first: they are few, the records they point to may be many.
    const from = through
      ? `${database.sql.joinFrom(`${q(through.table)} l0`, `${q(model.table)} ${alias}`, `${alias}.${q(model.primaryKey)} = l0.${q(through.otherKey)}`)} WHERE l0.${q(foreignKey)} = ?`
      : `${q(model.table)} ${alias} WHERE ${alias}.${q(foreignKey)} = ?`;
    const sql = `SELECT ${cols.join(", ")} FROM ${from} AND ${page.sql} ORDER BY ${orderSql} LIMIT ${limit + 1} OFFSET ${start}`;
    const lists = await database.getEach(sql, keys.map((key) => [key, ...page.params]));
    return lists.flatMap((list) => {
      const more = list.length > limit;
      if (more) list.pop();
      found.push({ rows: list.length, more });
      return list;
    });
  }

  const sql = `SELECT ${cols.join(", ")} FROM ${q(model.table)} ${alias} WHERE ${page.sql}${cursorSql} ORDER BY ${orderSql}${
    limit > 0 ? ` LIMIT ${limit + 1}${offset ? ` OFFSET ${offset}` : ""}` : ""
  }`;
  const all = chosen.total === chosen.page ? page : chosen.total ? await filtered(chosen.total) : inOrder;
  let total: number | undefined;
  let rows: Record<string, any>[] | null = null;
  const counts: Record<string, FacetValue[]> = {};
  if (crossed) {
    const { ids } = crossed;
    // The filter again: a record changed a moment ago must not come out with values it does not ask for.
    if (ids.length) rows = await getAll(`SELECT ${cols.join(", ")} FROM ${q(model.table)} ${alias} WHERE ${alias}.${crossed.id} IN (${ids.join(", ")}) AND ${page.sql} ORDER BY ${order.map(([n, d]) => database.sql.order(database.sql.sortLater(orderExpr(n)), d, isNullable(model, n))).join(", ")}`, page.params);
    else rows = [];
    if (rows.length !== ids.length) rows = null;
    else {
      noteAnswer();
      weigh(shape, -SETS_TAKE);
      if (wantCount) total = crossed.total;
      Object.assign(counts, crossed.facets);
    }
  }
  const totalSql = `SELECT COUNT(*) AS n FROM ${q(model.table)} ${alias} WHERE ${all.sql}`;
  if (!rows) await database.together<void>([
    async () => void (rows = opts.perParent ? await rowsPerParent(opts.perParent) : await getAll(sql, [...page.params, ...pageParams, ...orderParams])),
    ...(wantCount ? [async () => void (total = (await getOne<{ n: number }>(totalSql, all.params))?.n ?? 0)] : []),
    ...facetSql.map((f) => async () => void (counts[f.name] = (await getAll<{ value: any; n: number }>(f.sql, f.params)).map(({ value, n }) => ({ value, count: n })))),
  ]);
  rows ??= [];
  const { rowSets, lastTook } = currentDatabase();
  if (canCross && !crossed && rowSets && lastTook) {
    const took = [sql, ...(wantCount ? [totalSql] : []), ...facetSql.map((f) => f.sql)].reduce((sum, s) => sum + lastTook(s), 0);
    weigh(shape, took > HEAVY_MS ? SLOW_ADDS : -QUICK_TAKES);
  }
  const hasMore = limit > 0 && rows.length > limit;
  if (hasMore) rows = rows.slice(0, limit);
  rows = rows.map((r) => decodeRow(model, { ...r }));
  if (model.drafts && baseGrant.hidden.length) for (const r of rows) stripFields(r, baseGrant.hidden);

  const last = rows[rows.length - 1];
  const nextCursor = useCursor && hasMore && last ? encodeCursor(order.map(([n]) => last[n])) : null;

  await applyTranslations(model, rows, payload.locale);
  renderRichText(model, rows, payload.richText);

  // Strip helper columns that were not requested
  const keep = new Set([model.primaryKey, ...requested, ...(opts.required ?? [])]);
  const helper = [...needed].filter((n) => !keep.has(n));
  if (helper.length && payload.select?.length) for (const r of rows) for (const h of helper) r.__strip_after_include ??= helper;

  const meta: QueryResult["meta"] = { total, limit, offset: useCursor ? undefined : offset, nextCursor: useCursor ? nextCursor : undefined, hasMore };
  // As in the records: a yes or no is not 1 or 0. In the order asked.
  if (facets.length) meta.facets = Object.fromEntries(facets.map((name) => [name, counts[name].map(({ value, count }) => ({ value: fieldOf(model, name)?.type === "boolean" ? value === 1 : value, count }))]));
  if (!opts.unbounded) {
    meta.pagination = { defaultLimit: pg.defaultLimit, maxLimit: pg.maxLimit, includeLimit: pg.includeLimit, mode: pg.mode, countTotal: pg.countTotal };
    if (requestedLimit !== undefined && requestedLimit > pg.maxLimit) meta.limitCapped = { requested: requestedLimit, applied: limit };
  }
  return { data: rows, meta };
}

/* ----------------------------------------------------------------- includes */

function subPayload(value: boolean | QueryPayload, parent: QueryPayload): QueryPayload {
  const sub = value === true ? {} : { ...(value as QueryPayload) };
  sub.locale ??= parent.locale;
  sub.richText ??= parent.richText;
  delete sub.search;
  delete sub.facets;
  return sub;
}

/** Rows kept per parent for a to-many include: the request's limit, never above the target's includeLimit. */
function includeWindow(target: ModelDef, sub: QueryPayload) {
  const cap = effectivePagination(target).includeLimit;
  const start = Math.min(Math.max(Math.floor(Number(sub.offset ?? 0)) || 0, 0), Number.MAX_SAFE_INTEGER);
  const lim = Math.min(sub.limit ? Math.max(Math.floor(Number(sub.limit)) || cap, 1) : cap, cap);
  return { start, lim };
}

/** What belongs to one parent. */
interface Children {
  rows: Record<string, any>[];
  /** There are others after the limit. */
  more: boolean;
}

/**
 * The records of a hasMany, hasOne or manyToMany relation for many parents at once, by the parent's key (as text).
 * REST includes and GraphQL both come here: same permissions, filters, order and limits.
 */
export async function selectChildren(ctx: RequestContext, rel: RelationDef, keys: unknown[], sub: QueryPayload, reads: Reads | null = null): Promise<Map<string, Children>> {
  const target = getModel(rel.target!);
  const foreignKey = rel.foreignKey!;
  const { start, lim } = rel.type === "hasOne" ? { start: 0, lim: 1 } : includeWindow(target, sub);
  const through = rel.type === "manyToMany" ? { table: rel.through!, otherKey: rel.otherKey! } : undefined;
  if (through) noteTable(reads, through.table);
  const out = new Map<string, Children>();
  if (!keys.length) return out;

  // The key is read from the target too: a role that may not read it may not follow the relation.
  if (!through && authorize(ctx, target.name, "read").hidden.includes(foreignKey)) throw new HttpError(403, `Field "${foreignKey}" is not readable`);
  const required = through ? [] : [foreignKey];

  if (!through && !(await database.startsIndex(target.table, foreignKey, true))) {
    // Imported tables may have no index here: reading them once beats reading them once per parent.
    const where: Where = { [foreignKey]: { _in: keys } };
    const { data: rows } = await selectRows(ctx, target, { ...sub, where: sub.where ? { _and: [sub.where, where] } : where }, { unbounded: true, required, reads });
    for (const row of rows) {
      const key = String(row[foreignKey]);
      if (!out.has(key)) out.set(key, { rows: [], more: false });
      out.get(key)!.rows.push(row);
    }
    for (const list of out.values()) {
      list.more = list.rows.length > start + lim;
      list.rows = list.rows.slice(start, start + lim);
    }
    return out;
  }

  const found: PerParent["found"] = [];
  const { data } = await selectRows(ctx, target, sub, { unbounded: true, required, reads, perParent: { keys, foreignKey, through, start, limit: lim, found } });
  let at = 0;
  found.forEach(({ rows, more }, i) => out.set(String(keys[i]), { rows: data.slice(at, (at += rows)), more }));
  return out;
}

async function loadIncludes(ctx: RequestContext, model: ModelDef, rows: Record<string, any>[], payload: QueryPayload, truncated: Set<string>, reads: Reads | null, depth = 0, path = "") {
  if (!payload.include || !rows.length) return;
  if (depth > 5) throw new HttpError(400, "Includes nested too deep (max 5)");
  const include = Object.entries(payload.include).filter(([, value]) => value);
  for (const [name] of include) if (!relationOf(model, name)) throw new HttpError(400, `Unknown relation "${name}" on ${model.name}`);
  // Each one gives back what puts its records in the rows, so they go in the order asked whichever ends first.
  const fill = await database.together(include.map(([name, value]) => async (): Promise<() => void> => {
    const rel = relationOf(model, name)!;
    const sub = subPayload(value, payload);
    const subWhere = (extra: Where): Where => (sub.where ? { _and: [sub.where, extra] } : extra);

    if (rel.type === "belongsTo") {
      const target = getModel(rel.target!);
      const keys = [...new Set(rows.map((r) => r[rel.foreignKey!]).filter((v) => v !== null && v !== undefined))];
      const found = keys.length ? (await selectRows(ctx, target, { ...sub, where: subWhere({ [target.primaryKey]: { _in: keys } }) }, { unbounded: true, reads })).data : [];
      await loadIncludes(ctx, target, found, sub, truncated, reads, depth + 1, `${path}${name}.`);
      const map = new Map(found.map((r) => [String(r[target.primaryKey]), r]));
      return () => {
        for (const r of rows) r[name] = r[rel.foreignKey!] == null ? null : (map.get(String(r[rel.foreignKey!])) ?? null);
      };
    }
    if (rel.type !== "morphTo") {
      const keys = [...new Set(rows.map((r) => r[model.primaryKey]))];
      const children = await selectChildren(ctx, rel, keys, sub, reads);
      await loadIncludes(ctx, getModel(rel.target!), [...children.values()].flatMap((c) => c.rows), sub, truncated, reads, depth + 1, `${path}${name}.`);
      return () => {
        for (const r of rows) {
          const own = children.get(String(r[model.primaryKey]));
          if (rel.type !== "hasOne" && own?.more) truncated.add(path + name);
          r[name] = rel.type === "hasOne" ? (own?.rows[0] ?? null) : (own?.rows ?? []);
        }
      };
    }
    const byType = new Map<string, any[]>();
    for (const r of rows) {
      const t = r[`${rel.name}_type`];
      if (!t) continue;
      if (!byType.has(t)) byType.set(t, []);
      byType.get(t)!.push(r[`${rel.name}_id`]);
    }
    const found = new Map<string, any>();
    for (const [type, ids] of byType) {
      if (rel.morphTypes?.length && !rel.morphTypes.includes(type)) continue;
      const target = getModel(type);
      const { data: list } = await selectRows(ctx, target, { ...sub, where: subWhere({ [target.primaryKey]: { _in: ids } }) }, { unbounded: true, reads });
      for (const x of list) found.set(`${type}:${x[target.primaryKey]}`, { __type: type, ...x });
    }
    return () => {
      for (const r of rows) r[name] = found.get(`${r[`${rel.name}_type`]}:${r[`${rel.name}_id`]}`) ?? null;
    };
  }));
  for (const put of fill) put();
}

function stripHelpers(rows: Record<string, any>[]) {
  for (const r of rows) {
    const helper = r.__strip_after_include as string[] | undefined;
    if (helper) {
      for (const h of helper) delete r[h];
      delete r.__strip_after_include;
    }
    for (const v of Object.values(r)) {
      if (Array.isArray(v) && v.length && typeof v[0] === "object" && v[0] !== null) stripHelpers(v);
      else if (v && typeof v === "object" && !Array.isArray(v) && "__strip_after_include" in v) stripHelpers([v]);
    }
  }
}

/* ----------------------------------------------------------------- public API */

/** The POST /query engine: hooks, permissions, RLS, cache, includes. */
export async function query(ctx: RequestContext, modelName: string, input: QueryPayload = {}): Promise<QueryResult> {
  const model = getModel(modelName);
  const event = await runBefore("beforeQuery", { model, ctx, query: structuredClone(input ?? {}) });
  const payload = (event.query ?? {}) as QueryPayload;
  payload.locale ??= ctx.locale;

  let cacheKey: string | null = null;
  let hash = "";
  const grant = authorize(ctx, model.name, "read");
  if (model.cache.enabled && !payload.withDeleted && !payload.onlyDeleted) {
    const identity = ctx.kind === "apiKey" ? `key:${ctx.apiKey?.id}` : grant.userScoped || ctx.kind === "user" ? `${ctx.role}:${ctx.user?.id ?? ""}` : ctx.role;
    hash = hashPayload({ model: model.name, payload, identity });
    cacheKey = `q:${model.name}:${hash}`;
    const hit = cache.get(model.name, cacheKey) as QueryResult | undefined;
    if (hit) {
      const result = structuredClone(hit);
      result.meta.cached = true;
      runAfter("afterQuery", { model, ctx, query: payload, result });
      return result;
    }
  }

  const answer = async (reads: Reads | null) => {
    const result = await selectRows(ctx, model, payload, { reads });
    const truncated = new Set<string>();
    await loadIncludes(ctx, model, result.data, payload, truncated, reads);
    if (truncated.size) result.meta.truncatedIncludes = [...truncated];
    stripHelpers(result.data);
    return result;
  };
  let result: QueryResult;
  if (!cacheKey) result = await answer(null);
  else {
    const key = cacheKey;
    const keep = cache.isAskedAgain(hash);
    const since = cache.now();
    const { value, copy } = await cache.share(key, keep, async () => {
      const reads: Reads = { tables: new Set(), timed: false };
      await loadDependencies();
      return { result: await answer(reads), timed: reads.timed, tables: [...reads.tables] };
    });
    result = value.result;
    const ttl = model.cache.ttl || 60;
    if (keep && copy) cache.set(key, copy.result, copy.timed ? Math.min(ttl, TIMED_TTL) : ttl, copy.tables.map(tableTag), since);
  }
  runAfter("afterQuery", { model, ctx, query: payload, result });
  return { ...result, meta: { ...result.meta, cached: false } };
}

export async function findOne(ctx: RequestContext, modelName: string, id: string | number, payload: QueryPayload = {}) {
  const model = getModel(modelName);
  const res = await query(ctx, modelName, { ...payload, where: payload.where ? { _and: [payload.where, { [model.primaryKey]: id }] } : { [model.primaryKey]: id }, limit: 1 });
  return res.data[0] ?? null;
}

/** Raw read without permissions: snapshots, revisions, hooks. */
/** `lock`: inside a transaction that is going to change it. */
export async function rawRecord(model: ModelDef, id: string | number, lock = false) {
  const row = await getOne(`SELECT * FROM ${q(model.table)} WHERE ${q(model.primaryKey)} = ?${lock ? database.sql.lockRow : ""}`, [keyParam(model, id)]);
  return row ? decodeRow(model, { ...row }) : null;
}

/** Checks a record against a role's RLS filter, for writes and realtime. */
export async function matchesFilter(ctx: RequestContext, model: ModelDef, id: string | number, filter: Where | undefined) {
  if (!filter) return true;
  const { built: where, params } = await compiled(ctx, null, (c) => compileWhere(model, filter, "t0", c));
  return !!(await getOne(`SELECT 1 FROM ${q(model.table)} t0 WHERE t0.${q(model.primaryKey)} = ? AND ${where}`, [keyParam(model, id), ...params]));
}

export async function compileForBulk(ctx: RequestContext, model: ModelDef, where: Where, rls?: Where) {
  const { built, params } = await compiled(ctx, null, (c) => {
    const conds = [compileWhere(model, where, "t0", c)];
    if (rls) conds.push(compileWhere(model, rls, "t0", c));
    if (model.softDelete) conds.push(isLive("t0"));
    return conds;
  });
  return { sql: built.join(" AND "), params };
}

/** Unpaginated read for batch loaders (GraphQL DataLoader): permissions and RLS still apply. */
export async function selectMany(ctx: RequestContext, modelName: string, payload: QueryPayload, required: string[] = []) {
  const model = getModel(modelName);
  const { data: rows } = await selectRows(ctx, model, payload, { unbounded: true, required });
  stripHelpers(rows);
  return rows;
}
