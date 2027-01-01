import { hashPassword, verifyPassword } from "./auth.js";
import { assertAllowed, clear, hit, RULES } from "./bruteforce.js";
import { stableStringify } from "./cache.js";
import { getOne, q } from "../lib/db/index.js";
import { query } from "./query.js";
import { getModel } from "./registry.js";
import { HttpError, type RequestContext } from "./types.js";

// Checked when no record matches, so the answer takes as long as for a wrong password.
let nobody: string | undefined;

/**
 * "Is this the password of that record?" for sites that keep their own users in a data model.
 * Same answer for an unknown record and a wrong password; ten wrong tries lock the record for a while.
 */
export async function verifyRecordPassword(ctx: RequestContext, modelName: string, input: { where?: Record<string, any>; password?: string; field?: string }) {
  if (ctx.kind === "public") throw new HttpError(401, "An API key is required");
  const model = getModel(modelName);
  const fields = model.fields.filter((f) => f.type === "password");
  const field = input?.field ? fields.find((f) => f.name === input.field) : fields[0];
  if (!field) throw new HttpError(400, input?.field ? `"${input.field}" is not a password field of ${model.name}` : `${model.name} has no password field`);
  if (!input?.field && fields.length > 1) throw new HttpError(400, `Say which field: ${fields.map((f) => f.name).join(", ")}`);
  if (typeof input.password !== "string" || !input.password) throw new HttpError(400, "password required");
  if (!input.where || typeof input.where !== "object" || !Object.keys(input.where).length) throw new HttpError(400, "where required");
  const { data } = await query(ctx, model.name, { where: input.where, limit: 2 });
  if (data.length > 1) throw new HttpError(400, "where matches more than one record: use a unique field");
  const record = data[0] as Record<string, any> | undefined;
  // The key is always selected unless a role hides it.
  const id = record?.[model.primaryKey];
  const key = `verify:${model.name}:${field.name}:${id === undefined ? stableStringify(input.where) : `#${id}`}`;
  assertAllowed([key, RULES.verifyPerRecord]);
  // Before the check: many tries sent together cannot all find the count still low.
  hit([key, RULES.verifyPerRecord]);
  const stored = id === undefined ? null : ((await getOne<{ hash: string | null }>(`SELECT ${q(field.name)} AS hash FROM ${q(model.table)} WHERE ${q(model.primaryKey)} = ?`, [id]))?.hash ?? null);
  const ok = verifyPassword(input.password, stored ?? (nobody ??= hashPassword("no record has this one"))) && !!stored;
  if (!ok) throw new HttpError(401, "Wrong credentials");
  clear(key);
  return record;
}
