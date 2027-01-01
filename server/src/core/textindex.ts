import { database } from "../lib/db/index.js";
import type { TextIndex } from "../lib/db/types.js";
import { fieldOf, listModels } from "./registry.js";
import type { ModelDef } from "./types.js";

/** Indexes for a piece of text anywhere in a value: `_contains`, `_startsWith` and `_endsWith` on fields with `textIndex`. */

/** The text index of a field, or null when the schema does not ask for one. */
export function textIndexOf(model: ModelDef, field: string): TextIndex | null {
  if (model.introspected || !fieldOf(model, field)?.textIndex) return null;
  return { table: model.table, column: field, key: model.primaryKey, textKey: model.primaryKeyType === "TEXT" };
}

/** Makes the text indexes match the schema. At the start, after a restore and after each change of a model. */
export const syncTextIndexes = () => database.syncTextIndexes(listModels().flatMap((m) => m.fields.flatMap((f) => textIndexOf(m, f.name) ?? [])));
