import { cache } from "./cache.js";
import { getSetting, setSetting } from "./system.js";
import { HttpError, type CountMode, type ModelDef, type ModelPagination, type PaginationMode, type PaginationSettings } from "./types.js";

/**
 * Pagination resolves in cascade: request → model override → global settings → these built-in values.
 * A request's `limit` wins over the defaults but never exceeds the effective maxLimit.
 */
export const BUILTIN_PAGINATION: PaginationSettings = {
  defaultLimit: 25,
  maxLimit: 500,
  includeLimit: 100,
  countTotal: "always",
  mode: "both",
};

/** Hard ceiling no setting can exceed: one page is held in memory and serialized at once. */
export const HARD_MAX_LIMIT = 5000;

const COUNT_MODES: CountMode[] = ["always", "never", "onRequest"];
const MODES: PaginationMode[] = ["both", "offset", "cursor"];
const NUMERIC = ["defaultLimit", "maxLimit", "includeLimit"] as const;

export function globalPagination(): PaginationSettings {
  return { ...BUILTIN_PAGINATION, ...(getSetting<Partial<PaginationSettings>>("pagination") ?? {}) };
}

export type PaginationSource = "request" | "model" | "global";

export interface EffectivePagination extends PaginationSettings {
  defaultOrder?: ModelPagination["defaultOrder"];
  /** Where each value comes from, for the admin and for meta. */
  sources: Record<keyof PaginationSettings, Exclude<PaginationSource, "request">>;
}

export function effectivePagination(model: ModelDef): EffectivePagination {
  const g = globalPagination();
  const m = model.pagination ?? {};
  const out: any = { sources: {} };
  for (const k of Object.keys(BUILTIN_PAGINATION) as (keyof PaginationSettings)[]) {
    const own = m[k];
    out[k] = own !== undefined && own !== null ? own : g[k];
    out.sources[k] = own !== undefined && own !== null ? "model" : "global";
  }
  // A model default above its (possibly inherited) ceiling would be clamped anyway: make it explicit.
  out.defaultLimit = Math.min(out.defaultLimit, out.maxLimit);
  out.includeLimit = Math.min(out.includeLimit, out.maxLimit);
  if (m.defaultOrder?.field) out.defaultOrder = m.defaultOrder;
  return out as EffectivePagination;
}

function checkNumbers(p: Partial<PaginationSettings>, where: string) {
  for (const k of NUMERIC) {
    const v = p[k];
    if (v === undefined || v === null) continue;
    if (!Number.isInteger(v) || v < 1 || v > HARD_MAX_LIMIT) throw new HttpError(400, `${where}: ${k} must be an integer between 1 and ${HARD_MAX_LIMIT}`);
  }
  if (p.countTotal !== undefined && p.countTotal !== null && !COUNT_MODES.includes(p.countTotal)) throw new HttpError(400, `${where}: countTotal must be one of ${COUNT_MODES.join(", ")}`);
  if (p.mode !== undefined && p.mode !== null && !MODES.includes(p.mode)) throw new HttpError(400, `${where}: mode must be one of ${MODES.join(", ")}`);
}

export async function saveGlobalPagination(input: Partial<PaginationSettings>) {
  const next = { ...globalPagination(), ...input };
  for (const k of NUMERIC) next[k] = Number(next[k]);
  checkNumbers(next, "Pagination");
  if (next.defaultLimit > next.maxLimit) throw new HttpError(400, "Pagination: defaultLimit cannot exceed maxLimit");
  const clean: PaginationSettings = { defaultLimit: next.defaultLimit, maxLimit: next.maxLimit, includeLimit: next.includeLimit, countTotal: next.countTotal, mode: next.mode };
  await setSetting("pagination", clean);
  cache.clear(); // cached pages were computed with the old limits
  return clean;
}

/** Normalizes and validates a model override; returns undefined when nothing is overridden. */
export function normalizeModelPagination(model: Pick<ModelDef, "name" | "fields" | "primaryKey" | "timestamps">, input?: ModelPagination | null): ModelPagination | undefined {
  if (!input) return undefined;
  const out: ModelPagination = {};
  for (const k of NUMERIC) {
    const v = input[k] as unknown;
    if (v === undefined || v === null || v === "") continue;
    out[k] = Number(v);
  }
  if (input.countTotal) out.countTotal = input.countTotal;
  if (input.mode) out.mode = input.mode;
  checkNumbers(out, `Model "${model.name}" pagination`);
  if (out.defaultLimit && out.maxLimit && out.defaultLimit > out.maxLimit) throw new HttpError(400, `Model "${model.name}" pagination: defaultLimit cannot exceed maxLimit`);
  if (input.defaultOrder?.field) {
    const f = input.defaultOrder.field;
    const known = f === model.primaryKey || (model.timestamps && (f === "created_at" || f === "updated_at")) || model.fields.some((x) => x.name === f && x.type !== "json" && x.type !== "password" && x.type !== "component");
    if (!known) throw new HttpError(400, `Model "${model.name}" pagination: unknown or unsortable defaultOrder field "${f}"`);
    out.defaultOrder = { field: f, direction: input.defaultOrder.direction === "asc" ? "asc" : "desc" };
  }
  return Object.keys(out).length ? out : undefined;
}
