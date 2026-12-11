export type FieldType =
  | "string"
  | "text"
  | "integer"
  | "float"
  | "boolean"
  | "datetime"
  | "date"
  | "json"
  | "enum"
  | "uuid"
  | "media"
  | "component"
  | "virtual";

export interface FieldDef {
  name: string;
  type: FieldType;
  required?: boolean;
  unique?: boolean;
  default?: unknown;
  enumValues?: string[];
  /** For `component` fields: name of the reusable component. */
  component?: string;
  repeatable?: boolean;
  /** For `virtual` fields: SQL expression evaluated at read time (columns of the same row). */
  expression?: string;
  /** For i18n models: this field has per-locale variants. */
  translatable?: boolean;
  description?: string;
}

export type RelationType = "belongsTo" | "hasOne" | "hasMany" | "manyToMany" | "morphTo";

export interface RelationDef {
  name: string;
  type: RelationType;
  target?: string;
  /** belongsTo: column on this table. hasOne/hasMany: column on the target table. */
  foreignKey?: string;
  /** manyToMany: join table. */
  through?: string;
  /** manyToMany: column in the join table pointing to the target. */
  otherKey?: string;
  onDelete?: "CASCADE" | "SET NULL" | "RESTRICT" | "NO ACTION";
  /** belongsTo + unique = 1:1 */
  unique?: boolean;
  required?: boolean;
  /** morphTo: allowed target models. */
  morphTypes?: string[];
}

export interface ModelDef {
  name: string;
  table: string;
  primaryKey: string;
  primaryKeyType?: "INTEGER" | "TEXT";
  fields: FieldDef[];
  relations: RelationDef[];
  timestamps: boolean;
  softDelete: boolean;
  revisions: boolean;
  realtime: boolean;
  cache: { enabled: boolean; ttl: number };
  i18n: { enabled: boolean; locales: string[]; defaultLocale: string };
  introspected?: boolean;
  description?: string;
  /** Per-model override of the global pagination settings; every key is optional (unset = inherit). */
  pagination?: ModelPagination;
}

export type CountMode = "always" | "never" | "onRequest";
export type PaginationMode = "both" | "offset" | "cursor";

export interface PaginationSettings {
  /** Rows returned when the request has no `limit`. */
  defaultLimit: number;
  /** Ceiling for any `limit` a request asks for. */
  maxLimit: number;
  /** Ceiling for each to-many list loaded with `include` (per parent record). */
  includeLimit: number;
  /** When meta.total (COUNT(*)) is computed. */
  countTotal: CountMode;
  /** Which pagination styles requests may use. */
  mode: PaginationMode;
}

export interface ModelPagination extends Partial<PaginationSettings> {
  /** Ordering used when a request has no orderBy (the primary key is always appended). */
  defaultOrder?: { field: string; direction: "asc" | "desc" };
}

export interface ComponentDef {
  name: string;
  description?: string;
  fields: FieldDef[];
}

export interface User {
  id: number;
  email: string;
  role: string;
}

export interface ApiKeyInfo {
  id: number;
  name: string;
  scopes: Record<string, string[]>;
  rateLimit?: { windowMs: number; max: number } | null;
}

export interface RequestContext {
  kind: "user" | "apiKey" | "public" | "system";
  role: string;
  user?: User;
  apiKey?: ApiKeyInfo;
  ip?: string;
  locale?: string;
}

export const SYSTEM_CTX: RequestContext = { kind: "system", role: "admin" };

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
export function assertIdent(name: string, what = "name") {
  if (!IDENT.test(name)) throw new HttpError(400, `Invalid ${what}: ${name}`);
}
