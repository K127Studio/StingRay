import { all, get, run } from "./db.js";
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

export interface Role {
  name: string;
  description?: string;
  permissions: Record<string, ModelPermission>;
  rate_limit?: { windowMs: number; max: number } | null;
}

export interface Grant {
  filter?: Where;
  presets?: Record<string, unknown>;
  hidden: string[];
  readonly: string[];
  /** Whether the grant depends on who the user is (for cache keys). */
  userScoped: boolean;
}

const roles = new Map<string, Role>();

export function loadRoles() {
  roles.clear();
  for (const row of all<{ name: string; description: string; permissions: string; rate_limit: string | null }>(`SELECT * FROM _sr_roles`)) {
    roles.set(row.name, {
      name: row.name,
      description: row.description,
      permissions: JSON.parse(row.permissions || "{}"),
      rate_limit: row.rate_limit ? JSON.parse(row.rate_limit) : null,
    });
  }
}

export const listRoles = () => [...roles.values()];
export const getRole = (name: string) => roles.get(name);

export function saveRole(role: Role) {
  if (!/^[a-z][a-z0-9_-]*$/i.test(role.name)) throw new HttpError(400, "Invalid role name");
  run(
    `INSERT INTO _sr_roles (name, description, permissions, rate_limit) VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET description = excluded.description, permissions = excluded.permissions, rate_limit = excluded.rate_limit`,
    [role.name, role.description ?? "", role.permissions ?? {}, role.rate_limit ?? null],
  );
  loadRoles();
}

export function deleteRole(name: string) {
  if (["admin", "authenticated", "public"].includes(name)) throw new HttpError(400, "Built-in roles cannot be deleted");
  if (get(`SELECT 1 FROM _sr_users WHERE role = ?`, [name])) throw new HttpError(409, "Role still assigned to users");
  run(`DELETE FROM _sr_roles WHERE name = ?`, [name]);
  loadRoles();
}

export const isAdmin = (ctx: RequestContext) => ctx.kind === "system" || ctx.role === "admin";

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

const hasUserVar = (v: unknown) => JSON.stringify(v ?? null).includes("$user.");

export function authorize(ctx: RequestContext, model: string, op: Operation): Grant {
  if (isAdmin(ctx)) return { hidden: [], readonly: [], userScoped: false };

  if (ctx.kind === "apiKey" && ctx.apiKey) {
    const ops = ctx.apiKey.scopes[model] ?? ctx.apiKey.scopes["*"] ?? [];
    if (ops.includes(op) || ops.includes("*")) return { hidden: [], readonly: [], userScoped: false };
    throw new HttpError(403, `API key not allowed to ${op} ${model}`);
  }

  const role = roles.get(ctx.role);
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
