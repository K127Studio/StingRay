import DataLoader from "dataloader";
import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLFloat,
  GraphQLID,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  Kind,
  execute,
  parse,
  printSchema,
  specifiedRules,
  validate,
  GraphQLError,
  type DocumentNode,
  type SelectionSetNode,
  valueFromASTUntyped,
  type GraphQLFieldConfigMap,
  type GraphQLInputFieldConfigMap,
  type GraphQLOutputType,
  type GraphQLInputType,
} from "graphql";
import { config } from "../config.js";
import { all, q } from "../core/db.js";
import { stableStringify } from "../core/cache.js";
import {
  bulkCreate,
  cancelSchedule,
  createRecord,
  deleteRecord,
  discardDraft,
  publishRecord,
  requestChanges,
  saveDraft,
  singletonId,
  submitForReview,
  unpublishRecord,
  updateRecord,
  upsertSingleton,
} from "../core/mutations.js";
import { findOne, query, selectMany } from "../core/query.js";
import { getModel, listModels, onSchemaChange } from "../core/registry.js";
import { effectivePagination } from "../core/pagination.js";
import { HttpError, type FieldDef, type ModelDef, type RelationDef, type RequestContext } from "../core/types.js";

const JSONScalar = new GraphQLScalarType({
  name: "JSON",
  description: "Any JSON value: used for filters (same syntax as POST /query), components and json fields.",
  serialize: (v) => v,
  parseValue: (v) => v,
  parseLiteral: (ast, variables) => valueFromASTUntyped(ast, variables as any),
});

const pascal = (s: string) => s.replace(/(^|_)([a-z0-9])/g, (_, __, c: string) => c.toUpperCase());

interface GqlContext {
  ctx: RequestContext;
  loaders: Map<string, DataLoader<any, any>>;
}

function loader(gctx: GqlContext, key: string, batch: (keys: readonly any[]) => Promise<any[]>) {
  let l = gctx.loaders.get(key);
  if (!l) {
    l = new DataLoader(batch, { cacheKeyFn: (k) => String(k) });
    gctx.loaders.set(key, l);
  }
  return l;
}

function scalarFor(model: ModelDef, f: FieldDef, enums: Map<string, GraphQLEnumType>): any {
  switch (f.type) {
    case "integer":
    case "media":
      return GraphQLInt;
    case "float":
      return GraphQLFloat;
    case "boolean":
      return GraphQLBoolean;
    case "json":
    case "component":
    case "virtual":
    case "richtext":
      return JSONScalar;
    case "enum": {
      const valid = f.enumValues?.every((v) => /^[_A-Za-z][_0-9A-Za-z]*$/.test(v) && !["true", "false", "null"].includes(v));
      if (!valid) return GraphQLString;
      const name = `${pascal(model.name)}${pascal(f.name)}Enum`;
      if (!enums.has(name)) enums.set(name, new GraphQLEnumType({ name, values: Object.fromEntries(f.enumValues!.map((v) => [v, { value: v }])) }));
      return enums.get(name)!;
    }
    default:
      return GraphQLString;
  }
}

const pkType = (m: ModelDef) => (m.primaryKeyType === "TEXT" ? GraphQLString : GraphQLInt);

function build(): GraphQLSchema {
  const models = listModels();
  const enums = new Map<string, GraphQLEnumType>();
  const types = new Map<string, GraphQLObjectType>();
  const listArgs = {
    where: { type: JSONScalar },
    orderBy: { type: JSONScalar },
    limit: { type: GraphQLInt },
    offset: { type: GraphQLInt },
  };

  const relationField = (model: ModelDef, r: RelationDef) => {
    if (r.type === "morphTo") {
      return {
        type: JSONScalar,
        resolve: async (parent: any, _: any, g: GqlContext) => {
          const type = parent[`${r.name}_type`];
          const id = parent[`${r.name}_id`];
          if (!type || id == null) return null;
          return findOne(g.ctx, type, id);
        },
      };
    }
    const target = r.target!;
    const T = () => types.get(target)!;
    if (r.type === "belongsTo") {
      return {
        type: T(),
        resolve: (parent: any, _: any, g: GqlContext) => {
          const fk = parent[r.foreignKey!];
          if (fk == null) return null;
          const tm = getModel(target);
          return loader(g, `bt:${target}`, async (keys) => {
            const rows = selectMany(g.ctx, target, { where: { [tm.primaryKey]: { _in: [...keys] } } });
            const map = new Map(rows.map((x) => [String(x[tm.primaryKey]), x]));
            return keys.map((k) => map.get(String(k)) ?? null);
          }).load(fk);
        },
      };
    }
    const many = r.type === "hasMany" || r.type === "manyToMany";
    return {
      type: many ? new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(T()))) : T(),
      args: many ? listArgs : {},
      resolve: (parent: any, args: any, g: GqlContext) => {
        const tm = getModel(target);
        const pk = parent[model.primaryKey];
        const argKey = stableStringify(args ?? {});
        // Same window as REST includes: the requested limit, capped at the target's includeLimit.
        const slice = (list: any[]) => {
          const cap = effectivePagination(tm).includeLimit;
          const start = Math.max(args?.offset ?? 0, 0);
          return list.slice(start, start + Math.min(args?.limit ? Math.max(args.limit, 1) : cap, cap));
        };
        if (r.type === "manyToMany") {
          return loader(g, `m2m:${model.name}:${r.name}:${argKey}`, async (keys) => {
            const links = all(`SELECT ${q(r.foreignKey!)} AS a, ${q(r.otherKey!)} AS b FROM ${q(r.through!)} WHERE ${q(r.foreignKey!)} IN (${keys.map(() => "?").join(",")})`, [...keys]);
            const ids = [...new Set(links.map((l) => l.b))];
            const where = args?.where ? { _and: [args.where, { [tm.primaryKey]: { _in: ids } }] } : { [tm.primaryKey]: { _in: ids } };
            const rows = ids.length ? selectMany(g.ctx, target, { where, orderBy: args?.orderBy }) : [];
            const order = new Map(rows.map((x, i) => [String(x[tm.primaryKey]), i]));
            const byId = new Map(rows.map((x) => [String(x[tm.primaryKey]), x]));
            return keys.map((k) =>
              slice(
                links
                  .filter((l) => String(l.a) === String(k) && byId.has(String(l.b)))
                  .map((l) => byId.get(String(l.b))!)
                  .sort((x, y) => order.get(String(x[tm.primaryKey]))! - order.get(String(y[tm.primaryKey]))!),
              ),
            );
          }).load(pk);
        }
        return loader(g, `hm:${model.name}:${r.name}:${argKey}`, async (keys) => {
          const base = { [r.foreignKey!]: { _in: [...keys] } };
          const where = args?.where ? { _and: [args.where, base] } : base;
          const rows = selectMany(g.ctx, target, { where, orderBy: args?.orderBy }, [r.foreignKey!]);
          return keys.map((k) => {
            const list = rows.filter((x) => String(x[r.foreignKey!]) === String(k));
            return r.type === "hasOne" ? (list[0] ?? null) : slice(list);
          });
        }).load(pk);
      },
    };
  };

  for (const m of models) {
    types.set(
      m.name,
      new GraphQLObjectType({
        name: pascal(m.name),
        description: m.description,
        fields: () => {
          const fields: GraphQLFieldConfigMap<any, GqlContext> = {
            [m.primaryKey]: { type: new GraphQLNonNull(GraphQLID) },
          };
          for (const f of m.fields) if (f.type !== "password") fields[f.name] = { type: f.required && f.type !== "virtual" ? new GraphQLNonNull(scalarFor(m, f, enums)) : scalarFor(m, f, enums), description: f.description };
          for (const r of m.relations) {
            if (r.type === "belongsTo") fields[r.foreignKey!] = { type: pkType(getModel(r.target!)) as any };
            if (r.type === "morphTo") {
              fields[`${r.name}_type`] = { type: GraphQLString };
              fields[`${r.name}_id`] = { type: GraphQLString };
            }
          }
          if (m.timestamps) {
            fields.created_at = { type: GraphQLString };
            fields.updated_at = { type: GraphQLString };
          }
          if (m.softDelete) fields.deleted_at = { type: GraphQLString };
          if (m.drafts) {
            fields._status = { type: GraphQLString, description: "draft, in_review or published" };
            fields._published_at = { type: GraphQLString };
            fields._publish_at = { type: GraphQLString, description: "Scheduled publication" };
            fields._draft = { type: JSONScalar, description: "Pending changes (only for those who may see drafts)" };
          }
          for (const r of m.relations) if (!(r.name in fields)) fields[r.name] = relationField(m, r) as any;
          return fields;
        },
      }),
    );
  }

  const inputType = (m: ModelDef, kind: "Insert" | "Set") => {
    const fields: GraphQLInputFieldConfigMap = {};
    if (m.primaryKeyType === "TEXT" && kind === "Insert") fields[m.primaryKey] = { type: GraphQLString };
    for (const f of m.fields) if (f.type !== "virtual") fields[f.name] = { type: scalarFor(m, f, enums) };
    for (const r of m.relations) {
      if (r.type === "belongsTo") fields[r.foreignKey!] = { type: pkType(getModel(r.target!)) as any };
      if (r.type === "manyToMany") fields[r.name] = { type: new GraphQLList(GraphQLID) };
      if (r.type === "morphTo") fields[r.name] = { type: JSONScalar };
    }
    if (m.i18n.enabled) fields._translations = { type: JSONScalar };
    if (!Object.keys(fields).length) fields._empty = { type: GraphQLBoolean };
    return new GraphQLInputObjectType({ name: `${pascal(m.name)}${kind}Input`, fields });
  };

  const queryFields: GraphQLFieldConfigMap<any, GqlContext> = {};
  const mutationFields: GraphQLFieldConfigMap<any, GqlContext> = {};
  for (const m of models) {
    const T = types.get(m.name)!;
    const Page = new GraphQLObjectType({
      name: `${pascal(m.name)}Page`,
      fields: {
        data: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(T))) },
        total: { type: GraphQLInt },
        limit: { type: GraphQLInt },
        nextCursor: { type: GraphQLString },
        hasMore: { type: GraphQLBoolean },
        pagination: { type: JSONScalar, description: "Limits applied after the request → model → global cascade" },
      },
    });
    const args = {
      ...listArgs,
      cursor: { type: GraphQLString },
      count: { type: GraphQLBoolean },
      locale: { type: GraphQLString },
      ...(m.search.enabled ? { search: { type: GraphQLString, description: "Full-text search: every word must appear (prefix match)" } } : {}),
      richText: { type: GraphQLString, description: "json (default) or html" },
    };
    queryFields[m.name] = {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(T))),
      args,
      resolve: async (_, a, g) => (await query(g.ctx, m.name, clean(a))).data,
    };
    queryFields[`${m.name}_page`] = {
      type: new GraphQLNonNull(Page),
      args,
      resolve: async (_, a, g) => {
        const res = await query(g.ctx, m.name, clean(a));
        return { data: res.data, ...res.meta };
      },
    };
    queryFields[`${m.name}_by_pk`] = {
      type: T,
      args: { id: { type: new GraphQLNonNull(GraphQLID) }, locale: { type: GraphQLString } },
      resolve: (_, a, g) => findOne(g.ctx, m.name, a.id, { locale: a.locale }),
    };
    const Insert = inputType(m, "Insert");
    const SetInput = inputType(m, "Set");
    mutationFields[`create_${m.name}`] = { type: T, args: { data: { type: new GraphQLNonNull(Insert) } }, resolve: (_, a, g) => createRecord(g.ctx, m.name, plain(a.data)) };
    mutationFields[`update_${m.name}`] = {
      type: T,
      args: { id: { type: new GraphQLNonNull(GraphQLID) }, data: { type: new GraphQLNonNull(SetInput) } },
      resolve: (_, a, g) => updateRecord(g.ctx, m.name, a.id, plain(a.data)),
    };
    mutationFields[`delete_${m.name}`] = { type: JSONScalar, args: { id: { type: new GraphQLNonNull(GraphQLID) } }, resolve: (_, a, g) => deleteRecord(g.ctx, m.name, a.id) };
    mutationFields[`bulkCreate_${m.name}`] = {
      type: new GraphQLList(T),
      args: { items: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(Insert))) } },
      resolve: (_, a, g) => bulkCreate(g.ctx, m.name, a.items.map(plain)),
    };
    if (m.singleton) {
      queryFields[`${m.name}_single`] = {
        type: T,
        description: "The single record of this model (null before it is created)",
        args: { locale: { type: GraphQLString } },
        resolve: (_, a, g) => {
          const id = singletonId(m);
          return id === null ? null : findOne(g.ctx, m.name, id, { locale: a.locale });
        },
      };
      mutationFields[`upsert_${m.name}`] = { type: T, description: "Create or update the single record", args: { data: { type: new GraphQLNonNull(SetInput) } }, resolve: (_, a, g) => upsertSingleton(g.ctx, m.name, plain(a.data)) };
    }
    if (m.drafts) {
      const id = { id: { type: new GraphQLNonNull(GraphQLID) } };
      mutationFields[`saveDraft_${m.name}`] = {
        type: T,
        description: "Save changes as a draft: a published record keeps its live values until publish",
        args: { ...id, data: { type: new GraphQLNonNull(SetInput) } },
        resolve: (_, a, g) => saveDraft(g.ctx, m.name, a.id, plain(a.data)),
      };
      mutationFields[`discardDraft_${m.name}`] = { type: T, description: "Drop the pending changes of a published record", args: id, resolve: (_, a, g) => discardDraft(g.ctx, m.name, a.id) };
      mutationFields[`publish_${m.name}`] = {
        type: T,
        description: "Publish now (applying any pending draft), or schedule with at (ISO date-time in the future)",
        args: { ...id, at: { type: GraphQLString } },
        resolve: (_, a, g) => publishRecord(g.ctx, m.name, a.id, { at: a.at ?? null }),
      };
      mutationFields[`unpublish_${m.name}`] = { type: T, description: "Back to draft, hidden from the public API", args: id, resolve: (_, a, g) => unpublishRecord(g.ctx, m.name, a.id) };
      mutationFields[`cancelSchedule_${m.name}`] = { type: T, description: "Cancel a scheduled publication", args: id, resolve: (_, a, g) => cancelSchedule(g.ctx, m.name, a.id) };
      if (m.workflow.enabled) {
        mutationFields[`submit_${m.name}`] = { type: T, description: "Submit for review", args: { ...id, note: { type: GraphQLString } }, resolve: (_, a, g) => submitForReview(g.ctx, m.name, a.id, a.note ?? undefined) };
        mutationFields[`requestChanges_${m.name}`] = {
          type: T,
          description: "Send back to the editor (approvers only)",
          args: { ...id, comment: { type: new GraphQLNonNull(GraphQLString) } },
          resolve: (_, a, g) => requestChanges(g.ctx, m.name, a.id, a.comment),
        };
      }
    }
  }
  if (!models.length) queryFields._status = { type: GraphQLString, resolve: () => "No models yet: create one in the schema builder." };

  return new GraphQLSchema({
    query: new GraphQLObjectType({ name: "Query", fields: queryFields }),
    mutation: Object.keys(mutationFields).length ? new GraphQLObjectType({ name: "Mutation", fields: mutationFields }) : undefined,
  });
}

const plain = (o: any) => JSON.parse(JSON.stringify(o ?? {}));
const clean = (a: Record<string, any>) => Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined && v !== null));

let schema: GraphQLSchema | null = null;
onSchemaChange(() => {
  schema = null;
});

export function getSchema() {
  if (!schema) schema = build();
  return schema;
}

export const getSDL = () => printSchema(getSchema());

/**
 * Limits on what one request may ask for, checked before anything runs: a single query with hundreds
 * of aliased lists or deeply nested relations could otherwise tie up the server.
 */
export const GRAPHQL_LIMITS = { maxLength: 20_000, maxDepth: 8, maxFields: 300, maxRootFields: 20 };

function costErrors(doc: DocumentNode, ctx: RequestContext): string[] {
  const fragments = new Map(doc.definitions.flatMap((d) => (d.kind === Kind.FRAGMENT_DEFINITION ? [[d.name.value, d.selectionSet] as const] : [])));
  let fields = 0;
  let maxDepth = 0;
  let introspection = false;
  const walk = (set: SelectionSetNode, depth: number, seen: Set<string>) => {
    maxDepth = Math.max(maxDepth, depth);
    for (const sel of set.selections) {
      if (sel.kind === Kind.FIELD) {
        fields++;
        // Introspection answers come from the schema, not the database: not counted.
        if (sel.name.value === "__schema" || sel.name.value === "__type") {
          introspection = true;
          continue;
        }
        if (sel.selectionSet) walk(sel.selectionSet, depth + 1, seen);
      } else if (sel.kind === Kind.INLINE_FRAGMENT) walk(sel.selectionSet, depth, seen);
      else if (sel.kind === Kind.FRAGMENT_SPREAD && !seen.has(sel.name.value)) {
        const frag = fragments.get(sel.name.value);
        if (frag) walk(frag, depth, new Set([...seen, sel.name.value]));
      }
    }
  };
  const errors: string[] = [];
  for (const d of doc.definitions) {
    if (d.kind !== Kind.OPERATION_DEFINITION) continue;
    const roots = d.selectionSet.selections.length;
    if (roots > GRAPHQL_LIMITS.maxRootFields) errors.push(`Too many top-level fields: ${roots} (max ${GRAPHQL_LIMITS.maxRootFields})`);
    walk(d.selectionSet, 1, new Set());
  }
  if (maxDepth > GRAPHQL_LIMITS.maxDepth) errors.push(`Query too deep: ${maxDepth} levels (max ${GRAPHQL_LIMITS.maxDepth})`);
  if (fields > GRAPHQL_LIMITS.maxFields) errors.push(`Query too large: ${fields} fields (max ${GRAPHQL_LIMITS.maxFields})`);
  // In production the schema is not handed to anonymous callers; admins and API keys still see it.
  if (introspection && config.isProduction && ctx.kind === "public") errors.push("Introspection is disabled for anonymous requests");
  return errors;
}

export async function executeGraphQL(ctx: RequestContext, body: { query?: string; variables?: Record<string, unknown>; operationName?: string }) {
  if (!body?.query || typeof body.query !== "string") throw new HttpError(400, "Missing query");
  if (body.query.length > GRAPHQL_LIMITS.maxLength) throw new HttpError(400, `Query too long (max ${GRAPHQL_LIMITS.maxLength} characters)`);
  const schema = getSchema();
  let doc: DocumentNode;
  try {
    doc = parse(body.query);
  } catch (error) {
    return { errors: [{ message: (error as GraphQLError).message, locations: (error as GraphQLError).locations, extensions: { status: 400 } }] };
  }
  const problems = [...validate(schema, doc, specifiedRules).map((e) => ({ message: e.message, locations: e.locations })), ...costErrors(doc, ctx).map((message) => ({ message }))];
  if (problems.length) return { errors: problems.map((e) => ({ ...e, extensions: { status: 400 } })) };
  const result = await execute({
    schema,
    document: doc,
    variableValues: body.variables,
    operationName: body.operationName,
    contextValue: { ctx, loaders: new Map() } satisfies GqlContext,
  });
  if (result.errors) {
    return {
      ...result,
      errors: result.errors.map((e) => ({
        message: e.message,
        path: e.path,
        locations: e.locations,
        extensions: { status: (e.originalError as HttpError | undefined)?.status ?? 400 },
      })),
    };
  }
  return result;
}
