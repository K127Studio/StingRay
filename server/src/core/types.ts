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
  | "virtual"
  /** Formatted text as a ProseMirror/Tiptap JSON document ({ type: "doc", content: [...] }). */
  | "richtext"
  /** Written in clear, stored as a scrypt hash, never returned: checked with POST /api/:model/verify. */
  | "password";

/** Checks applied on every write, after the type check. All optional. */
export interface FieldValidation {
  /** Numbers: smallest and largest value. */
  min?: number;
  max?: number;
  /** Text: length in characters (rich text: of its plain text). */
  minLength?: number;
  maxLength?: number;
  /** Text: JavaScript regular expression the whole value must match. */
  pattern?: string;
  format?: "email" | "url" | "slug";
  /** Shown instead of the default error. */
  message?: string;
}

/** Shows (and requires) the field only when another field of the record matches. */
export interface FieldCondition {
  field: string;
  op: "eq" | "neq" | "in" | "truthy" | "falsy";
  value?: unknown;
}

export interface FieldDef {
  name: string;
  type: FieldType;
  required?: boolean;
  unique?: boolean;
  /** An index, so filters and sorting on this field stay fast with many records. Not for JSON, rich text, passwords and computed fields. */
  index?: boolean;
  /** String and text: `_contains`, `_startsWith` and `_endsWith` stay fast with many records, from three characters up. */
  textIndex?: boolean;
  default?: unknown;
  enumValues?: string[];
  /** For `component` fields: name of the reusable component. */
  component?: string;
  repeatable?: boolean;
  /** For `virtual` fields: SQL expression evaluated at read time (columns of the same row). */
  expression?: string;
  /** For i18n models: this field has per-locale variants. */
  translatable?: boolean;
  /**
   * For i18n models, string, text and json fields: the column itself holds every language, as JSON keyed by
   * language, {"en": "Hello", "it": "Ciao"}, at the top or anywhere inside. The API gives it back as it is:
   * whoever reads it picks the language. This only says so, for apps such as translators.
   */
  perLanguage?: boolean;
  description?: string;
  validation?: FieldValidation;
  /** Conditional field: hidden in the editor and not required while the condition is false. */
  condition?: FieldCondition;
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

/** An index on one or more columns. Their order counts: first the ones compared with a value, then the one that sorts. */
export interface IndexDef {
  fields: string[];
  /** No two records may have the same values together. */
  unique?: boolean;
}

export interface ModelDef {
  name: string;
  table: string;
  primaryKey: string;
  primaryKeyType?: "INTEGER" | "TEXT";
  fields: FieldDef[];
  relations: RelationDef[];
  /** Indexes on several columns, or unique together. For one field, `index` on the field is enough. */
  indexes?: IndexDef[];
  timestamps: boolean;
  softDelete: boolean;
  revisions: boolean;
  realtime: boolean;
  cache: { enabled: boolean; ttl: number };
  i18n: { enabled: boolean; locales: string[]; defaultLocale: string };
  /** Draft & publish: _status, _published_at, _publish_at (scheduled) and _draft (pending changes). */
  drafts: boolean;
  /** Review before publishing: only admins and these roles may publish; others submit for review. */
  workflow: { enabled: boolean; publishRoles: string[] };
  /** Site preview URL, e.g. https://example.com/blog/{slug}?preview={token}. {field} and {token} are filled in. */
  previewUrl?: string;
  /** At most one record (site settings, homepage, footer). */
  singleton: boolean;
  /** Full-text search (SQLite FTS5) on these fields: query with { search: "words" }. */
  search: { enabled: boolean; fields: string[] };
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
  /** Set by a valid preview token: drafts become readable for that one record. */
  preview?: { model: string; id: string };
}

/** Columns Stingray adds to models with drafts on. */
export const DRAFT_COLUMNS = ["_status", "_published_at", "_publish_at", "_draft"] as const;
export type PublishStatus = "draft" | "in_review" | "published";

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
