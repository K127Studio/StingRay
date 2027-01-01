import { cache } from "./cache.js";
import { getAll, getOne, run } from "../lib/db/index.js";
import { HttpError, type RequestContext } from "./types.js";

export type Operation = "create" | "read" | "update" | "delete";
export type Where = Record<string, any>;

interface OpRule {
  /** Row-level security: merged (AND) into every query of this operation. */
  filter?: Where;
  /** Values forced on create/update, e.g. { owner_id: "$user.id" }. */
  presets?: Record<string, unknown>;
}

export interface ModelPermission {
  create?: boolean | OpRule;
  read?: boolean | OpRule;
  update?: boolean | OpRule;
  delete?: boolean | OpRule;
  fields?: { hidden?: string[]; readonly?: string[] };
}

/* ----------------------------------------------------------------- the panel, section by section */

export const SECTIONS = ["content", "media", "schema", "apiKeys", "webhooks", "automations", "apps", "users", "settings", "backups"] as const;
export type Section = (typeof SECTIONS)[number];
/** "custom" exists for content only: the role's per-model permissions decide. */
export type Level = "none" | "read" | "write" | "custom";
export type Panel = Partial<Record<Section, Level>>;

/**
 * Two kinds of role. A role for people says which sections of the panel they may view or change.
 * "public" stands for API requests with no key and only has per-model permissions.
 */
export interface Role {
  name: string;
  description?: string;
  /** Per-model permissions: always for "public", and for the content section when it is "custom". */
  permissions: Record<string, ModelPermission>;
  panel?: Panel;
  rate_limit?: { windowMs: number; max: number } | null;
}

export interface Grant {
  filter?: Where;
  presets?: Record<string, unknown>;
  hidden: string[];
  readonly: string[];
  /** Whether the grant depends on who the user is (for cache keys). */
  userScoped: boolean;
  /** Whether the row filter compares with the current time. */
  timeScoped: boolean;
}

const roles = new Map<string, Role>();

export async function loadRoles() {
  roles.clear();
  for (const row of await getAll<{ name: string; description: string; permissions: string; panel: string | null; rate_limit: string | null }>(`SELECT * FROM _sr_roles`)) {
    roles.set(row.name, {
      name: row.name,
      description: row.description,
      permissions: JSON.parse(row.permissions || "{}"),
      panel: JSON.parse(row.panel || "{}"),
      rate_limit: row.rate_limit ? JSON.parse(row.rate_limit) : null,
    });
  }
}

export const listRoles = () => [...roles.values()];
export const getRole = (name: string) => roles.get(name);

function checkPanel(name: string, input: unknown): Panel {
  if (name === "admin" || name === "public") return {};
  const out: Panel = {};
  for (const [section, level] of Object.entries((input ?? {}) as Record<string, unknown>)) {
    if (!SECTIONS.includes(section as Section)) throw new HttpError(400, `Unknown panel section: ${section}`);
    if (!["none", "read", "write"].includes(level as string) && !(level === "custom" && section === "content")) throw new HttpError(400, `Unknown access level for ${section}: ${level}`);
    if (level !== "none") out[section as Section] = level as Level;
  }
  return out;
}

export async function saveRole(ctx: RequestContext, role: Role) {
  if (!/^[a-z][a-z0-9_-]*$/i.test(role.name)) throw new HttpError(400, "Invalid role name");
  const current = getRole(role.name);
  const panel = checkPanel(role.name, role.panel ?? current?.panel);
  if (current) assertWithin(ctx, current);
  assertWithin(ctx, { ...role, panel });
  await run(
    `INSERT INTO _sr_roles (name, description, permissions, panel, rate_limit) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET description = excluded.description, permissions = excluded.permissions, panel = excluded.panel, rate_limit = excluded.rate_limit`,
    [role.name, role.description ?? "", role.permissions ?? {}, panel, role.rate_limit ?? null],
  );
  await loadRoles();
  cache.clear();
}

export async function deleteRole(ctx: RequestContext, name: string) {
  if (["admin", "public"].includes(name)) throw new HttpError(400, "Built-in roles cannot be deleted");
  const role = getRole(name);
  if (role) assertWithin(ctx, role);
  if (await getOne(`SELECT 1 FROM _sr_users WHERE role = ?`, [name])) throw new HttpError(409, "Role still assigned to users");
  await run(`DELETE FROM _sr_roles WHERE name = ?`, [name]);
  await loadRoles();
}

export const isAdmin = (ctx: RequestContext) => ctx.kind === "system" || (ctx.kind === "user" && ctx.role === "admin");

export function panelLevel(ctx: RequestContext, section: Section): Level {
  if (isAdmin(ctx)) return "write";
  if (ctx.kind !== "user") return "none";
  const panel = roles.get(ctx.role)?.panel ?? {};
  const level = panel[section] ?? "none";
  // Records show images: whoever works on content can at least look at the library.
  if (section === "media" && level === "none" && (panel.content ?? "none") !== "none") return "read";
  return level;
}

export const hasPanel = (ctx: RequestContext) => SECTIONS.some((s) => panelLevel(ctx, s) !== "none");
export const panelOf = (ctx: RequestContext): Panel => Object.fromEntries(SECTIONS.map((s) => [s, panelLevel(ctx, s)]));

const covers = (own: Level, other: Level) => other === "none" || own === "write" || (own === "read" && other === "read");

/** Nobody hands out, or takes over, more access than they have themselves. */
function assertWithin(ctx: RequestContext, role: Role) {
  if (isAdmin(ctx)) return;
  if (role.name === "admin") throw new HttpError(403, "Only an admin can do this to the admin role");
  // The public role opens data to everyone: that takes full access to the content.
  const panel: Panel = role.name === "public" ? { content: "write" } : (role.panel ?? {});
  for (const s of SECTIONS) if (!covers(panelLevel(ctx, s), panel[s] ?? "none")) throw new HttpError(403, `The role "${role.name}" has more access than yours`);
}

/** Checks that this person may give the role to someone. */
export function assertCanAssign(ctx: RequestContext, name: string) {
  const role = getRole(name);
  if (!role || name === "public") throw new HttpError(400, name ? `Unknown role: ${name}` : "Choose a role");
  assertWithin(ctx, role);
}

/** Checks that this person may change a user who has the role (a deleted role gives no access). */
export function assertCanManage(ctx: RequestContext, name: string) {
  assertWithin(ctx, getRole(name) ?? { name, permissions: {} });
}

/** Replaces "$user.id", "$user.email", "$user.role", "$now" inside filters and presets. */
export function substitute<T>(value: T, ctx: RequestContext): T {
  if (typeof value === "string") {
    if (value === "$now") return new Date().toISOString() as T;
    const m = /^\$user\.(id|email|role)$/.exec(value);
    if (m) {
      if (!ctx.user) return null as T;
      return (ctx.user as any)[m[1]] as T;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, ctx)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, ctx)])) as T;
  }
  return value;
}

const hasNow = (v: unknown) => JSON.stringify(v ?? null).includes('"$now"');
const hasUserVar = (v: unknown) => JSON.stringify(v ?? null).includes("$user.");

export function authorize(ctx: RequestContext, model: string, op: Operation): Grant {
  if (isAdmin(ctx)) return { hidden: [], readonly: [], userScoped: false, timeScoped: false };

  if (ctx.kind === "apiKey" && ctx.apiKey) {
    const ops = ctx.apiKey.scopes[model] ?? ctx.apiKey.scopes["*"] ?? [];
    if (ops.includes(op) || ops.includes("*")) return { hidden: [], readonly: [], userScoped: false, timeScoped: false };
    throw new HttpError(403, `API key not allowed to ${op} ${model}`);
  }

  const role = roles.get(ctx.role);
  if (ctx.kind === "user") {
    const level = panelLevel(ctx, "content");
    if (level === "write" || (level === "read" && op === "read")) return { hidden: [], readonly: [], userScoped: false, timeScoped: false };
    if (level !== "custom") throw new HttpError(403, level === "read" ? "Your role can view content but not change it" : "Your role has no access to content");
  }
  const perm = role?.permissions[model] ?? role?.permissions["*"];
  const rule = perm?.[op];
  if (!rule) throw new HttpError(ctx.kind === "public" ? 401 : 403, `Role "${ctx.role}" cannot ${op} ${model}`);
  const r: OpRule = rule === true ? {} : rule;
  return {
    filter: r.filter ? substitute(r.filter, ctx) : undefined,
    presets: r.presets ? substitute(r.presets, ctx) : undefined,
    hidden: perm?.fields?.hidden ?? [],
    readonly: perm?.fields?.readonly ?? [],
    userScoped: hasUserVar(r.filter) || hasUserVar(r.presets),
    timeScoped: hasNow(r.filter),
  };
}

export function canAccess(ctx: RequestContext, model: string, op: Operation) {
  try {
    authorize(ctx, model, op);
    return true;
  } catch {
    return false;
  }
}

/**
 * Like authorize, for operations that work on whole records (history, trash, export, preview): a
 * role limited to some rows or fields of the model is refused, or it would see the rest.
 */
export function authorizeWhole(ctx: RequestContext, model: string, op: Operation) {
  const g = authorize(ctx, model, op);
  if (g.filter || g.presets || g.hidden.length || g.readonly.length) throw new HttpError(403, `Your role only reaches part of ${model}: this needs access to whole records`);
}
export function canAccessWhole(ctx: RequestContext, model: string, op: Operation) {
  try {
    authorizeWhole(ctx, model, op);
    return true;
  } catch {
    return false;
  }
}

/** What the panel needs to know to show the right fields and buttons of a model. */
export function modelAccess(ctx: RequestContext, model: string) {
  const grant = (op: Operation) => {
    try {
      return authorize(ctx, model, op);
    } catch {
      return null;
    }
  };
  const [read, create, update, del] = [grant("read"), grant("create"), grant("update"), grant("delete")];
  return { read: !!read, create: !!create, update: !!update, delete: !!del, whole: canAccessWhole(ctx, model, "read"), hidden: read?.hidden ?? [], readonly: (update ?? create)?.readonly ?? [] };
}

/* ----------------------------------------------------------------- drafts, publishing, media */

const scopesOf = (ctx: RequestContext, model: string) => ctx.apiKey?.scopes[model] ?? ctx.apiKey?.scopes["*"] ?? [];

/** People who may read the model in the panel: they also see drafts and the trash. */
export const isEditor = (ctx: RequestContext, model: string) => isAdmin(ctx) || (ctx.kind === "user" && canAccess(ctx, model, "read"));
/** Drafts and records in review: editors, and API keys that were given "drafts" on purpose ("*" is not enough). */
export const seesDrafts = (ctx: RequestContext, model: string) => isEditor(ctx, model) || (ctx.kind === "apiKey" && scopesOf(ctx, model).includes("drafts"));
/** A key given "publish" approves records of models with the review workflow on. */
export const keyMayPublish = (ctx: RequestContext, model: string) => ctx.kind === "apiKey" && scopesOf(ctx, model).includes("publish");

/** The scope name of the media library. Models cannot be called like this. */
export const MEDIA_SCOPE = "_media";
export const keyMayMedia = (ctx: RequestContext, op: Operation) => ctx.kind === "apiKey" && !!ctx.apiKey?.scopes[MEDIA_SCOPE]?.includes(op);

const DATA_OPS = ["read", "create", "update", "delete"];
/** Valid scopes, none beyond what the person creating the key may do. */
export function checkScopes(ctx: RequestContext, input: unknown): Record<string, string[]> {
  if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) throw new HttpError(400, "scopes must be an object");
  const out: Record<string, string[]> = {};
  const content = panelLevel(ctx, "content");
  for (const [name, ops] of Object.entries((input ?? {}) as Record<string, unknown>)) {
    if (!Array.isArray(ops)) throw new HttpError(400, `scopes.${name} must be a list of operations`);
    const allowed = name === MEDIA_SCOPE ? DATA_OPS : [...DATA_OPS, "drafts", "publish", "*"];
    for (const op of ops) {
      if (!allowed.includes(op)) throw new HttpError(400, `Unknown operation "${op}" for ${name}`);
      const reads = op === "read" || op === "drafts";
      const need = (op === "drafts" ? "read" : op === "publish" ? "update" : op) as Operation;
      const ok =
        name === MEDIA_SCOPE
          ? covers(panelLevel(ctx, "media"), reads ? "read" : "write")
          : content === "custom" && name !== "*" && op !== "*"
            ? canAccessWhole(ctx, name, need)
            : covers(content, reads ? "read" : "write");
      if (!ok) throw new HttpError(403, `You cannot give a key "${op}" on ${name === MEDIA_SCOPE ? "media" : name}: your role does not have it`);
    }
    out[name] = [...new Set(ops as string[])];
  }
  return out;
}

/** Removes fields the reader may not see, also from the pending draft and its translations. */
export function stripFields(row: Record<string, any>, hidden: string[]) {
  if (!hidden.length) return row;
  for (const h of hidden) delete row[h];
  if (row._draft && typeof row._draft === "object") {
    const draft = structuredClone(row._draft);
    for (const h of hidden) {
      delete draft[h];
      for (const t of Object.values(draft.__translations ?? {})) delete (t as Record<string, unknown>)[h];
    }
    row._draft = draft;
  }
  return row;
}
