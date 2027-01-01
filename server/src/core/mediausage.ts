import { getAll, database, q } from "../lib/db/index.js";
import { decodeRow } from "./query.js";
import { getComponent, listModels } from "./registry.js";
import type { FieldDef, ModelDef } from "./types.js";

/**
 * Which records use a file of the media library, whatever the data model: media fields (also inside
 * components) hold its id; text, rich text and JSON hold its address, /media/<id>/<name>. Translations,
 * changes waiting to be published and records in the trash count too: they can come back.
 */

type Data = Record<string, any>;
export interface MediaUse {
  model: string;
  id: string | number;
  field: string;
}

const ADDRESS = /\/media\/(\d+)/g;
const parsed = (value: unknown) => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

function idsIn(field: FieldDef, value: unknown): number[] {
  if (value === null || value === undefined || field.type === "password" || field.type === "virtual") return [];
  if (field.type === "media") return [Number(value)];
  if (field.type === "component") {
    const inside = getComponent(field.component!).fields;
    return [parsed(value)].flat().flatMap((item: any) => inside.flatMap((f) => idsIn(f, item?.[f.name])));
  }
  return [...(typeof value === "string" ? value : JSON.stringify(value)).matchAll(ADDRESS)].map((m) => Number(m[1]));
}

/** The files a record uses, by field. `row`: the record as hooks get it, or part of it. */
function used(model: ModelDef, row: Data | null | undefined): { field: string; ids: number[] }[] {
  if (!row) return [];
  const { __translations = {}, ...draft } = (parsed(row._draft) ?? {}) as Data;
  const versions = [row, draft, ...Object.values({ ...row._translations }), ...Object.values(__translations)] as Data[];
  return model.fields.map((f) => ({ field: f.name, ids: versions.flatMap((v) => idsIn(f, v?.[f.name])) })).filter((u) => u.ids.length);
}
export const mediaInRecord = (model: ModelDef, row: Data | null | undefined): number[] => [...new Set(used(model, row).flatMap((u) => u.ids))];

async function everyUse(only?: number): Promise<(MediaUse & { ids: number[] })[]> {
  const out: (MediaUse & { ids: number[] })[] = [];
  for (const model of listModels()) {
    const columns = model.fields.filter((f) => f.type !== "virtual" && f.type !== "password").map((f) => f.name);
    if (!columns.length) continue;
    if (model.drafts) columns.push("_draft");
    const translations = new Map<string, Data>();
    if (model.i18n.enabled)
      for (const t of await getAll<{ record_id: string; locale: string; data: string }>(`SELECT record_id, locale, data FROM _sr_translations WHERE model = ? AND data LIKE '%/media/%'`, [model.name]))
        translations.set(t.record_id, { ...translations.get(t.record_id), [t.locale]: JSON.parse(t.data) });
    // For one file the database leaves out most rows; what is left is read properly below.
    const where = only === undefined ? "" : ` WHERE ${[...columns.map((c) => database.sql.like(`CAST(${q(c)} AS TEXT)`)), ...(translations.size ? [`CAST(${q(model.primaryKey)} AS TEXT) IN (SELECT record_id FROM _sr_translations WHERE model = ? AND data LIKE '%/media/%')`] : [])].join(" OR ")}`;
    const rows = await getAll(`SELECT ${[model.primaryKey, ...columns].map(q).join(", ")} FROM ${q(model.table)}${where}`, only === undefined ? [] : [...columns.map(() => `%${only}%`), ...(translations.size ? [model.name] : [])]);
    for (const raw of rows) {
      const id = raw[model.primaryKey];
      for (const u of used(model, { ...decodeRow(model, { ...raw }), _translations: translations.get(String(id)) })) out.push({ model: model.name, id, ...u });
    }
  }
  return out;
}

/** The records that use a file, one line per field. */
export const mediaUsage = async (id: number): Promise<MediaUse[]> => (await everyUse(id)).filter((u) => u.ids.includes(id)).map(({ ids, ...use }) => use);
export const usedMedia = async (): Promise<Set<number>> => new Set((await everyUse()).flatMap((u) => u.ids));
