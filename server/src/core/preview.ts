import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import { all } from "./db.js";
import { decodeRow, rawRecord } from "./query.js";
import { getModel } from "./registry.js";
import { richTextToHtml } from "./richtext.js";
import { HttpError, type ModelDef } from "./types.js";

/**
 * Preview tokens let a site show one record as the editor sees it (pending draft included) without
 * signing in: HMAC over model, id and expiry, so a token opens that record only, for a limited time.
 */

const DEFAULT_TTL_S = 3600;
const sign = (payload: string) => createHmac("sha256", `${config.jwtSecret}:preview`).update(payload).digest("base64url");

export function issuePreviewToken(model: string, id: string | number, ttlSeconds = DEFAULT_TTL_S) {
  const exp = Math.floor(Date.now() / 1000) + Math.min(Math.max(ttlSeconds, 60), 7 * 86400);
  const payload = `${model}:${id}:${exp}`;
  return { token: `${exp}.${sign(payload)}`, expiresAt: new Date(exp * 1000).toISOString() };
}

export function verifyPreviewToken(model: string, id: string | number, token: string) {
  const [expRaw, sig] = String(token ?? "").split(".");
  const exp = Number(expRaw);
  if (!exp || !sig || exp * 1000 < Date.now()) throw new HttpError(401, "Preview link expired or invalid");
  const expected = Buffer.from(sign(`${model}:${id}:${exp}`));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new HttpError(401, "Preview link expired or invalid");
}

/** The site URL for a preview: {token}, {id} and any {field} of the record are filled in. */
export function previewUrl(model: ModelDef, record: Record<string, any>, token: string) {
  if (!model.previewUrl) return null;
  return model.previewUrl.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (_, key: string) => {
    if (key === "token") return encodeURIComponent(token);
    if (key === "id") return encodeURIComponent(String(record[model.primaryKey]));
    const v = record._draft?.[key] ?? record[key];
    return v === null || v === undefined ? "" : encodeURIComponent(String(v));
  });
}

/** The record as it will look once published: live values with the pending draft on top. */
export function previewRecord(modelName: string, id: string, opts: { locale?: string; richText?: string } = {}) {
  const model = getModel(modelName);
  const row = rawRecord(model, id);
  if (!row || (model.softDelete && row.deleted_at)) throw new HttpError(404, "Not found");
  const { __links, __review, ...draft } = (row._draft ?? {}) as Record<string, any>;
  const merged: Record<string, any> = decodeRow(model, { ...row, ...draft });
  delete merged._draft;
  if (model.i18n.enabled && opts.locale && opts.locale !== model.i18n.defaultLocale) {
    const t = all<{ data: string }>(`SELECT data FROM _sr_translations WHERE model = ? AND record_id = ? AND locale = ?`, [model.name, id, opts.locale])[0];
    if (t) for (const [k, v] of Object.entries(JSON.parse(t.data))) if (v !== null && v !== "") merged[k] = v;
  }
  if (opts.richText === "html") for (const f of model.fields) if (f.type === "richtext" && merged[f.name]) merged[f.name] = richTextToHtml(merged[f.name]);
  return { ...merged, _preview: true, _pendingChanges: !!row._draft };
}
