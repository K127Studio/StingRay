import { BASE } from "./router";

const KEY = "stingray.session";

/**
 * The server answers every API path also under /stingray/_, so the panel works on a domain where the
 * site owns everything else. Paths in the code stay the public ones ("/api/posts").
 */
const API = `${BASE}/_`;
export const apiUrl = (path: string) => (path.startsWith("/") && !path.startsWith(`${API}/`) ? `${API}${path}` : path);
/** Back to the address the site uses ("/media/12/photo.jpg"). */
export const publicPath = (url: string) => (url.startsWith(`${API}/`) ? url.slice(API.length) : url);

export interface Session {
  accessToken: string;
  refreshToken: string;
  user: { id: number; email: string; role: string };
}

export const session = {
  get(): Session | null {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? "null");
    } catch {
      return null;
    }
  },
  set(s: Session | null) {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
    window.dispatchEvent(new Event("stingray:session"));
  },
};

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

let refreshing: Promise<boolean> | null = null;
async function tryRefresh() {
  const s = session.get();
  if (!s?.refreshToken) return false;
  refreshing ??= fetch(apiUrl("/auth/refresh"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: s.refreshToken }) })
    .then(async (r) => {
      // The server is busy or restarting: the session is still good.
      if (r.status >= 500) throw new ApiError(r.status, (await r.json().catch(() => null))?.error ?? "The server is not answering: try again in a moment");
      if (!r.ok) return false;
      session.set(await r.json());
      return true;
    })
    .finally(() => setTimeout(() => (refreshing = null), 0));
  return refreshing;
}

/* Requests in flight, for the decorative manta (it glows and flaps while the UI waits for data). */
let inFlight = 0;
const loadingListeners = new Set<(n: number) => void>();
export const onLoadingChange = (fn: (n: number) => void) => (loadingListeners.add(fn), () => void loadingListeners.delete(fn));
const setInFlight = (n: number) => {
  inFlight = n;
  for (const fn of loadingListeners) fn(n);
};

export async function request<T = any>(method: string, path: string, body?: unknown, opts: { raw?: boolean; retry?: boolean } = {}): Promise<T> {
  // Retries (after a token refresh) are already counted by the outer call.
  if (opts.retry === false) return send<T>(method, path, body, opts);
  setInFlight(inFlight + 1);
  try {
    return await send<T>(method, path, body, opts);
  } finally {
    setInFlight(inFlight - 1);
  }
}

async function send<T>(method: string, path: string, body: unknown, opts: { raw?: boolean; retry?: boolean }): Promise<T> {
  const headers: Record<string, string> = {};
  const s = session.get();
  if (s) headers.authorization = `Bearer ${s.accessToken}`;
  const isForm = body instanceof FormData;
  if (body !== undefined && !isForm) headers["content-type"] = "application/json";
  const res = await fetch(apiUrl(path), { method, headers, body: body === undefined ? undefined : isForm ? body : JSON.stringify(body) });
  if (res.status === 401 && opts.retry !== false && s) {
    if (await tryRefresh()) return request(method, path, body, { ...opts, retry: false });
    session.set(null);
  }
  if (opts.raw) {
    if (!res.ok) throw new ApiError(res.status, await res.text());
    return (await res.text()) as T;
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json.error ?? res.statusText, json.details);
  return json as T;
}

export const api = {
  get: <T = any>(p: string) => request<T>("GET", p),
  post: <T = any>(p: string, b?: unknown) => request<T>("POST", p, b ?? {}),
  put: <T = any>(p: string, b?: unknown) => request<T>("PUT", p, b ?? {}),
  patch: <T = any>(p: string, b?: unknown) => request<T>("PATCH", p, b ?? {}),
  del: <T = any>(p: string) => request<T>("DELETE", p),
  text: (p: string) => request<string>("GET", p, undefined, { raw: true }),
};

export async function download(path: string, filename: string) {
  const s = session.get();
  const res = await fetch(apiUrl(path), { headers: s ? { authorization: `Bearer ${s.accessToken}` } : {} });
  if (!res.ok) throw new ApiError(res.status, await res.text());
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- shared types (mirror of the server) */

export type FieldType = "string" | "text" | "integer" | "float" | "boolean" | "datetime" | "date" | "json" | "enum" | "uuid" | "media" | "component" | "virtual" | "richtext" | "password";
export interface FieldValidation {
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: "email" | "url" | "slug";
  message?: string;
}
export interface FieldCondition {
  field: string;
  op: "eq" | "neq" | "in" | "truthy" | "falsy";
  value?: unknown;
}
export type PublishStatus = "draft" | "in_review" | "published";
export interface FieldDef {
  name: string;
  type: FieldType;
  required?: boolean;
  unique?: boolean;
  index?: boolean;
  textIndex?: boolean;
  default?: unknown;
  enumValues?: string[];
  component?: string;
  repeatable?: boolean;
  expression?: string;
  translatable?: boolean;
  perLanguage?: boolean;
  description?: string;
  validation?: FieldValidation;
  condition?: FieldCondition;
}
export type RelationType = "belongsTo" | "hasOne" | "hasMany" | "manyToMany" | "morphTo";
export interface RelationDef {
  name: string;
  type: RelationType;
  target?: string;
  foreignKey?: string;
  through?: string;
  otherKey?: string;
  onDelete?: string;
  unique?: boolean;
  required?: boolean;
  morphTypes?: string[];
}
export interface ModelAccess {
  read: boolean;
  create: boolean;
  update: boolean;
  delete: boolean;
  /** Every row and field: history, trash, export and preview need it. */
  whole: boolean;
  hidden: string[];
  readonly: string[];
}
export interface IndexDef {
  fields: string[];
  unique?: boolean;
}
export interface ModelDef {
  name: string;
  table: string;
  primaryKey: string;
  primaryKeyType?: "INTEGER" | "TEXT";
  fields: FieldDef[];
  relations: RelationDef[];
  indexes?: IndexDef[];
  timestamps: boolean;
  softDelete: boolean;
  revisions: boolean;
  realtime: boolean;
  cache: { enabled: boolean; ttl: number };
  i18n: { enabled: boolean; locales: string[]; defaultLocale: string };
  introspected?: boolean;
  description?: string;
  drafts?: boolean;
  workflow?: { enabled: boolean; publishRoles: string[] };
  previewUrl?: string;
  singleton?: boolean;
  search?: { enabled: boolean; fields: string[] };
  /** Read-only, from the server: what the signed-in person may do with its records. */
  access?: ModelAccess;
  /** Per-model override; unset keys inherit the global settings. */
  pagination?: ModelPagination;
  /** Read-only, from the server: the resolved values and where each comes from. */
  effectivePagination?: PaginationSettings & { defaultOrder?: ModelPagination["defaultOrder"]; sources: Record<keyof PaginationSettings, "model" | "global"> };
}
export type CountMode = "always" | "never" | "onRequest";
export type PaginationMode = "both" | "offset" | "cursor";
export interface PaginationSettings {
  defaultLimit: number;
  maxLimit: number;
  includeLimit: number;
  countTotal: CountMode;
  mode: PaginationMode;
}
export interface ModelPagination extends Partial<PaginationSettings> {
  defaultOrder?: { field: string; direction: "asc" | "desc" };
}
export interface ComponentDef {
  name: string;
  description?: string;
  fields: FieldDef[];
}
