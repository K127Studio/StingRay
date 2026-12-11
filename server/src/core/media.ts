import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import sharp from "sharp";
import { config } from "../config.js";
import { all, get, run, now } from "./db.js";
import { getSetting } from "./system.js";
import { HttpError } from "./types.js";

/* ----------------------------------------------------------------- adapters */

export interface StorageAdapter {
  name: string;
  put(key: string, body: Buffer, mime: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

class LocalAdapter implements StorageAdapter {
  name = "local";
  private root = resolve(config.mediaDir);
  private path(key: string) {
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root)) throw new HttpError(400, "Invalid key");
    return p;
  }
  async put(key: string, body: Buffer) {
    const p = this.path(key);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
  async get(key: string) {
    const p = this.path(key);
    if (!existsSync(p)) throw new HttpError(404, "File not found");
    return readFileSync(p);
  }
  async delete(key: string) {
    rmSync(this.path(key), { force: true });
  }
}

interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** S3-compatible storage (Amazon S3, Cloudflare R2, MinIO) with AWS Signature V4, no SDK. */
export class S3Adapter implements StorageAdapter {
  constructor(
    public name: "s3" | "r2",
    private c: S3Config,
  ) {
    if (!c.endpoint || !c.bucket || !c.accessKeyId || !c.secretAccessKey) throw new HttpError(500, `${name} storage is not configured`);
  }
  private async send(method: string, key: string, body?: Buffer, mime?: string) {
    const url = new URL(`${this.c.endpoint.replace(/\/$/, "")}/${this.c.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`);
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
    const date = amzDate.slice(0, 8);
    const payloadHash = createHash("sha256").update(body ?? "").digest("hex");
    const headers: Record<string, string> = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
    if (mime) headers["content-type"] = mime;
    const signed = Object.keys(headers).sort();
    const canonical = [method, url.pathname, "", ...signed.map((h) => `${h}:${headers[h]}`), "", signed.join(";"), payloadHash].join("\n");
    const scope = `${date}/${this.c.region || "auto"}/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
    const hmac = (k: Buffer | string, d: string) => createHmac("sha256", k).update(d).digest();
    const kSigning = hmac(hmac(hmac(hmac(`AWS4${this.c.secretAccessKey}`, date), this.c.region || "auto"), "s3"), "aws4_request");
    const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.c.accessKeyId}/${scope}, SignedHeaders=${signed.join(";")}, Signature=${signature}`;
    const res = await fetch(url, { method, headers, body: body ? new Uint8Array(body) : undefined });
    if (!res.ok && !(method === "DELETE" && res.status === 404)) throw new HttpError(502, `${this.name} ${method} failed: ${res.status} ${await res.text()}`);
    return res;
  }
  async put(key: string, body: Buffer, mime: string) {
    await this.send("PUT", key, body, mime);
  }
  async get(key: string) {
    return Buffer.from(await (await this.send("GET", key)).arrayBuffer());
  }
  async delete(key: string) {
    await this.send("DELETE", key);
  }
}

export function adapterFor(driver?: string): StorageAdapter {
  const settings = getSetting("storage");
  const d = driver ?? settings.driver ?? "local";
  if (d === "s3" || d === "r2") return new S3Adapter(d, settings.s3);
  return new LocalAdapter();
}

/* ----------------------------------------------------------------- media library */

const MAX_SIZE = 50 * 1024 * 1024;

export async function uploadMedia(file: File, alt?: string) {
  if (file.size > MAX_SIZE) throw new HttpError(413, "File too large (max 50 MB)");
  const buffer = Buffer.from(await file.arrayBuffer());
  const ext = extname(file.name).toLowerCase().replace(/[^.a-z0-9]/g, "");
  const key = `${new Date().toISOString().slice(0, 7)}/${randomBytes(10).toString("hex")}${ext}`;
  let width: number | null = null;
  let height: number | null = null;
  if (file.type.startsWith("image/") && file.type !== "image/svg+xml") {
    try {
      const meta = await sharp(buffer).metadata();
      width = meta.width ?? null;
      height = meta.height ?? null;
    } catch {
      /* not decodable: stored as is */
    }
  }
  const adapter = adapterFor();
  await adapter.put(key, buffer, file.type || "application/octet-stream");
  const res = run(
    `INSERT INTO _sr_media (filename, original_name, mime, size, width, height, driver, storage_key, alt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [key.split("/").pop(), file.name, file.type || "application/octet-stream", buffer.length, width, height, adapter.name, key, alt ?? null, now()],
  );
  return getMedia(Number(res.lastInsertRowid));
}

export function getMedia(id: number) {
  const row = get<any>(`SELECT * FROM _sr_media WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, "Media not found");
  return { ...row, url: `/media/${row.id}/${encodeURIComponent(row.original_name)}` };
}

export function listMedia() {
  return all(`SELECT * FROM _sr_media ORDER BY id DESC LIMIT 500`).map((row) => ({ ...row, url: `/media/${row.id}/${encodeURIComponent(row.original_name)}` }));
}

export async function deleteMedia(id: number) {
  const row = getMedia(id);
  await adapterFor(row.driver).delete(row.storage_key);
  rmSync(resolve(config.mediaDir, ".cache", String(id)), { recursive: true, force: true });
  run(`DELETE FROM _sr_media WHERE id = ?`, [id]);
}

export interface Transform {
  w?: number;
  h?: number;
  fit?: "cover" | "contain" | "inside" | "outside" | "fill";
  format?: "webp" | "avif" | "jpeg" | "png";
  q?: number;
}

/** On-the-fly resize, crop and conversion, cached on disk per variant. */
export async function readMedia(id: number, t: Transform) {
  const row = getMedia(id);
  const wantsTransform = (t.w || t.h || t.format) && row.mime.startsWith("image/") && row.mime !== "image/svg+xml" && row.mime !== "image/gif";
  if (!wantsTransform) return { body: await adapterFor(row.driver).get(row.storage_key), mime: row.mime };
  const clamp = (n?: number) => (n ? Math.min(Math.max(Math.round(n), 1), 4000) : undefined);
  const spec = { w: clamp(t.w), h: clamp(t.h), fit: t.fit ?? "cover", format: t.format, q: Math.min(Math.max(t.q ?? 80, 1), 100) };
  const cacheFile = join(resolve(config.mediaDir), ".cache", String(id), `${spec.w ?? 0}x${spec.h ?? 0}_${spec.fit}_${spec.q}.${spec.format ?? "orig"}`);
  const mime = spec.format ? `image/${spec.format}` : row.mime;
  if (existsSync(cacheFile)) return { body: readFileSync(cacheFile), mime };
  let img = sharp(await adapterFor(row.driver).get(row.storage_key)).rotate();
  if (spec.w || spec.h) img = img.resize({ width: spec.w, height: spec.h, fit: spec.fit, withoutEnlargement: true });
  if (spec.format) img = img.toFormat(spec.format, { quality: spec.q });
  const body = await img.toBuffer();
  mkdirSync(dirname(cacheFile), { recursive: true });
  writeFileSync(cacheFile, body);
  return { body, mime };
}
