import { getAll, q } from "../lib/db/index.js";
import { bulkCreate } from "./mutations.js";
import { decodeRow } from "./query.js";
import { getModel, physicalColumns } from "./registry.js";
import { HttpError, type RequestContext } from "./types.js";

/** RFC 4180 CSV parser: quotes, escaped quotes, newlines inside quotes, , or ; separators. */
export function parseCsv(text: string): Record<string, string>[] {
  const clean = text.replace(/^﻿/, "");
  const firstLine = clean.split(/\r?\n/, 1)[0] ?? "";
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const [header, ...body] = rows.filter((r) => r.some((c) => c !== ""));
  if (!header) return [];
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ""])));
}

const csvCell = (v: unknown) => {
  if (v === null || v === undefined) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function exportModel(modelName: string, format: "csv" | "json") {
  const model = getModel(modelName);
  const cols = physicalColumns(model);
  const rows = (await getAll(`SELECT ${cols.map(q).join(", ")} FROM ${q(model.table)} ORDER BY ${q(model.primaryKey)}`)).map((r) => decodeRow(model, { ...r }));
  if (format === "json") return JSON.stringify(rows, null, 2);
  return [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n");
}

/**
 * Import rows through the normal create path (validation, hooks, revisions, webhooks), in one
 * transaction. `mapping` maps source column → model field; unmapped columns are dropped.
 */
export async function importModel(ctx: RequestContext, modelName: string, body: { format: "csv" | "json"; content: string; mapping?: Record<string, string> }) {
  const model = getModel(modelName);
  let rows: Record<string, any>[];
  if (body.format === "json") {
    const parsed = JSON.parse(body.content);
    rows = Array.isArray(parsed) ? parsed : parsed.data;
    if (!Array.isArray(rows)) throw new HttpError(400, "JSON must be an array of objects");
  } else rows = parseCsv(body.content);
  const writable = new Set([
    ...model.fields.filter((f) => f.type !== "virtual").map((f) => f.name),
    ...model.relations.filter((r) => r.type === "belongsTo").map((r) => r.foreignKey!),
  ]);
  const mapped = rows.map((row) => {
    const out: Record<string, any> = {};
    for (const [src, value] of Object.entries(row)) {
      const target = body.mapping ? body.mapping[src] : src;
      if (!target || !writable.has(target)) continue;
      if (value === "" && body.format === "csv") continue;
      const field = model.fields.find((f) => f.name === target);
      out[target] = body.format === "csv" && (field?.type === "json" || field?.type === "component") ? JSON.parse(String(value)) : value;
    }
    return out;
  });
  const created = await bulkCreate(ctx, modelName, mapped);
  return { imported: created.length };
}
