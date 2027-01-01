import { createHash, createHmac, randomBytes } from "node:crypto";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname, extname, join, resolve } from "node:path";
import sharp from "sharp";
import { config } from "../config.js";
import { cache } from "./cache.js";
import { getAll, getOne, run, now, insert, database } from "../lib/db/index.js";
import { openSecret } from "./settingsecrets.js";
import { getSetting } from "./system.js";
import { HttpError } from "./types.js";

/* ----------------------------------------------------------------- adapters */

export interface StorageAdapter {
  name: string;
  put(key: string, body: Buffer, mime: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  /** Stores a file from disk without holding it all in memory (backups). */
  putFile(key: string, path: string, mime: string): Promise<void>;
  /** Writes a stored file to disk without holding it all in memory (backups). */
  getToFile(key: string, path: string): Promise<void>;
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
  async putFile(key: string, path: string) {
    const p = this.path(key);
    mkdirSync(dirname(p), { recursive: true });
    copyFileSync(path, p);
  }
  async getToFile(key: string, path: string) {
    const p = this.path(key);
    if (!existsSync(p)) throw new HttpError(404, "File not found");
    copyFileSync(p, path);
  }
}

/** Multipart uploads to S3/R2: parts of this size (S3 needs at least 5 MB except the last). */
const PART_SIZE = 16 * 1024 * 1024;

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
  private async send(method: string, key: string, body?: Buffer, mime?: string, query: Record<string, string> = {}) {
    const url = new URL(`${this.c.endpoint.replace(/\/$/, "")}/${this.c.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`);
    // Signature V4 canonical query: sorted, every key and value URI-encoded ("uploads" becomes "uploads=").
    const canonicalQuery = Object.keys(query)
      .sort()
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`)
      .join("&");
    if (canonicalQuery) url.search = canonicalQuery;
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
    const date = amzDate.slice(0, 8);
    const payloadHash = createHash("sha256").update(body ?? "").digest("hex");
    const headers: Record<string, string> = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
    if (mime) headers["content-type"] = mime;
    const signed = Object.keys(headers).sort();
    const canonical = [method, url.pathname, canonicalQuery, ...signed.map((h) => `${h}:${headers[h]}`), "", signed.join(";"), payloadHash].join("\n");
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
  async putFile(key: string, path: string, mime: string) {
    const size = statSync(path).size;
    if (size <= PART_SIZE) return this.put(key, readFileSync(path), mime);
    const created = await (await this.send("POST", key, undefined, mime, { uploads: "" })).text();
    const uploadId = created.match(/<UploadId>([^<]+)<\/UploadId>/)?.[1];
    if (!uploadId) throw new HttpError(502, `${this.name}: no UploadId in the multipart answer`);
    const handle = await open(path, "r");
    try {
      const parts: string[] = [];
      for (let n = 1, offset = 0; offset < size; n++, offset += PART_SIZE) {
        const chunk = Buffer.alloc(Math.min(PART_SIZE, size - offset));
        await handle.read(chunk, 0, chunk.length, offset);
        const res = await this.send("PUT", key, chunk, undefined, { partNumber: String(n), uploadId });
        parts.push(`<Part><PartNumber>${n}</PartNumber><ETag>${res.headers.get("etag")}</ETag></Part>`);
      }
      const done = Buffer.from(`<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`);
      const res = await this.send("POST", key, done, "application/xml", { uploadId });
      // S3 can answer 200 with an error in the body.
      const text = await res.text();
      if (text.includes("<Error>")) throw new HttpError(502, `${this.name} multipart upload failed: ${text.slice(0, 300)}`);
    } catch (error) {
      await this.send("DELETE", key, undefined, undefined, { uploadId }).catch(() => {});
      throw error;
    } finally {
      await handle.close();
    }
  }
  async getToFile(key: string, path: string) {
    const res = await this.send("GET", key);
    if (!res.body) throw new HttpError(502, `${this.name}: empty answer`);
    await pipeline(Readable.fromWeb(res.body as any), createWriteStream(path));
  }
}

export function adapterFor(driver?: string): StorageAdapter {
  const settings = getSetting("storage");
  const d = driver ?? settings.driver ?? "local";
  if (d === "s3" || d === "r2") return new S3Adapter(d, { ...settings.s3, secretAccessKey: openSecret(settings.s3?.secretAccessKey) });
  return new LocalAdapter();
}

/* ----------------------------------------------------------------- media library */

const MAX_SIZE = 50 * 1024 * 1024;

/** Reads a file and stores it under a new key: shared by upload and replace. */
async function storeFile(file: File) {
  if (file.size > MAX_SIZE) throw new HttpError(413, "File too large (max 50 MB)");
  const buffer = Buffer.from(await file.arrayBuffer());
  const ext = extname(file.name).toLowerCase().replace(/[^.a-z0-9]/g, "");
  const key = `${new Date().toISOString().slice(0, 7)}/${randomBytes(10).toString("hex")}${ext}`;
  let width: number | null = null;
  let height: number | null = null;
  if (file.type.startsWith("image/") && file.type !== "image/svg+xml") {
    try {
      const meta = await sharp(buffer).rotate().metadata();
      // EXIF-rotated photos: report the size they are shown at.
      const swap = (meta.orientation ?? 1) >= 5;
      width = (swap ? meta.height : meta.width) ?? null;
      height = (swap ? meta.width : meta.height) ?? null;
    } catch {
      /* not decodable: stored as is */
    }
  }
  const adapter = adapterFor();
  const mime = file.type || "application/octet-stream";
  await adapter.put(key, buffer, mime);
  return { key, buffer, width, height, mime, driver: adapter.name };
}

async function folderId(value: unknown): Promise<number | null> {
  if (value === null || value === undefined || value === "" || value === "root") return null;
  const id = Number(value);
  if (!await getOne(`SELECT 1 FROM _sr_media_folders WHERE id = ?`, [id])) throw new HttpError(400, "Unknown folder");
  return id;
}

export async function uploadMedia(file: File, alt?: string, folder?: unknown) {
  const stored = await storeFile(file);
  const newId = await insert(
    `INSERT INTO _sr_media (filename, original_name, mime, size, width, height, driver, storage_key, alt, folder_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [stored.key.split("/").pop(), file.name, stored.mime, stored.buffer.length, stored.width, stored.height, stored.driver, stored.key, alt ?? null, await folderId(folder), now(), now()],
  );
  return getMedia(newId);
}

/** Swaps the file behind a media id: every record using it shows the new file, URLs keep working. */
export async function replaceMedia(id: number, file: File) {
  const old = await getMedia(id);
  const stored = await storeFile(file);
  await run(`UPDATE _sr_media SET filename = ?, original_name = ?, mime = ?, size = ?, width = ?, height = ?, driver = ?, storage_key = ?, updated_at = ? WHERE id = ?`, [
    stored.key.split("/").pop(),
    file.name,
    stored.mime,
    stored.buffer.length,
    stored.width,
    stored.height,
    stored.driver,
    stored.key,
    now(),
    id,
  ]);
  rmSync(resolve(config.mediaDir, ".cache", String(id)), { recursive: true, force: true });
  await adapterFor(old.driver).delete(old.storage_key).catch((error) => console.warn("[stingray] old media file not removed:", (error as Error).message));
  return getMedia(id);
}

export async function updateMediaInfo(id: number, b: { alt?: string | null; title?: string | null; caption?: string | null; folderId?: unknown; focal?: { x: number; y: number } | null }) {
  await getMedia(id);
  const sets: string[] = [];
  const params: unknown[] = [];
  const set = (col: string, v: unknown) => (sets.push(`${col} = ?`), params.push(v));
  for (const k of ["alt", "title", "caption"] as const) if (b[k] !== undefined) set(k, b[k] === "" ? null : b[k]);
  if (b.folderId !== undefined) set("folder_id", await folderId(b.folderId));
  if (b.focal !== undefined) {
    const clamp = (n: unknown) => Math.min(Math.max(Number(n), 0), 1);
    if (b.focal && (Number.isNaN(Number(b.focal.x)) || Number.isNaN(Number(b.focal.y)))) throw new HttpError(400, "focal needs x and y between 0 and 1");
    set("focal_x", b.focal ? clamp(b.focal.x) : null);
    set("focal_y", b.focal ? clamp(b.focal.y) : null);
    // Crops depend on the focal point: drop the cached variants.
    rmSync(resolve(config.mediaDir, ".cache", String(id)), { recursive: true, force: true });
  }
  if (!sets.length) return getMedia(id);
  set("updated_at", now());
  await run(`UPDATE _sr_media SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
  return getMedia(id);
}

/* ----------------------------------------------------------------- folders */

export async function listFolders() {
  return await getAll(`SELECT f.*, (SELECT COUNT(*) FROM _sr_media m WHERE m.folder_id = f.id) AS files FROM _sr_media_folders f ORDER BY LOWER(f.name), f.id`);
}

export async function createFolder(name: string, parent?: unknown) {
  const clean = String(name ?? "").trim();
  if (!clean || clean.length > 80) throw new HttpError(400, "Folder name: 1 to 80 characters");
  const newId = await insert(`INSERT INTO _sr_media_folders (name, parent_id, created_at) VALUES (?, ?, ?)`, [clean, await folderId(parent), now()]);
  return await getOne(`SELECT * FROM _sr_media_folders WHERE id = ?`, [newId]);
}

export async function updateFolder(id: number, b: { name?: string; parentId?: unknown }) {
  if (!await getOne(`SELECT 1 FROM _sr_media_folders WHERE id = ?`, [id])) throw new HttpError(404, "Folder not found");
  if (b.name !== undefined) {
    const clean = String(b.name).trim();
    if (!clean || clean.length > 80) throw new HttpError(400, "Folder name: 1 to 80 characters");
    await run(`UPDATE _sr_media_folders SET name = ? WHERE id = ?`, [clean, id]);
  }
  if (b.parentId !== undefined) {
    const parent = await folderId(b.parentId);
    // No cycles: the new parent cannot be the folder or one of its descendants.
    for (let p = parent; p !== null; p = (await getOne<{ parent_id: number | null }>(`SELECT parent_id FROM _sr_media_folders WHERE id = ?`, [p]))?.parent_id ?? null)
      if (p === id) throw new HttpError(400, "A folder cannot go inside itself");
    await run(`UPDATE _sr_media_folders SET parent_id = ? WHERE id = ?`, [parent, id]);
  }
  return await getOne(`SELECT * FROM _sr_media_folders WHERE id = ?`, [id]);
}

/** Deletes a folder; its files and subfolders move up to its parent, nothing is lost. */
export async function deleteFolder(id: number) {
  const folder = await getOne<{ parent_id: number | null }>(`SELECT parent_id FROM _sr_media_folders WHERE id = ?`, [id]);
  if (!folder) throw new HttpError(404, "Folder not found");
  await run(`UPDATE _sr_media SET folder_id = ? WHERE folder_id = ?`, [folder.parent_id, id]);
  await run(`UPDATE _sr_media_folders SET parent_id = ? WHERE parent_id = ?`, [folder.parent_id, id]);
  await run(`DELETE FROM _sr_media_folders WHERE id = ?`, [id]);
}

export async function getMedia(id: number) {
  const row = await getOne<any>(`SELECT * FROM _sr_media WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, "Media not found");
  return { ...row, url: `/media/${row.id}/${encodeURIComponent(row.original_name)}` };
}

/** folder: a folder id, "root" (no folder) or undefined (everything). `without`: files to leave out. */
export async function listMedia(folder?: string, search?: string, without?: Set<number>) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (folder === "root") where.push("folder_id IS NULL");
  else if (folder) {
    where.push("folder_id = ?");
    params.push(Number(folder));
  }
  if (search?.trim()) {
    where.push(`(${["original_name", "alt", "title"].map((c) => database.sql.like(c, false)).join(" OR ")})`);
    const like = `%${search.trim()}%`;
    params.push(like, like, like);
  }
  // Written in the query: there may be more of them than a query takes parameters. They are numbers.
  if (without?.size) where.push(`id NOT IN (${[...without].map(Number).filter(Number.isSafeInteger).join(", ")})`);
  return (await getAll(`SELECT * FROM _sr_media${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT 500`, params)).map((row) => ({
    ...row,
    url: `/media/${row.id}/${encodeURIComponent(row.original_name)}`,
  }));
}

export async function deleteMedia(id: number) {
  const row = await getMedia(id);
  await adapterFor(row.driver).delete(row.storage_key);
  rmSync(resolve(config.mediaDir, ".cache", String(id)), { recursive: true, force: true });
  await run(`DELETE FROM _sr_media WHERE id = ?`, [id]);
  await cache.invalidateTable("_sr_media", true); // records that used the file now have none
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
  const row = await getMedia(id);
  const wantsTransform = (t.w || t.h || t.format) && row.mime.startsWith("image/") && row.mime !== "image/svg+xml" && row.mime !== "image/gif";
  if (!wantsTransform) return { body: await adapterFor(row.driver).get(row.storage_key), mime: row.mime };
  const clamp = (n?: number) => (n ? Math.min(Math.max(Math.round(n), 1), 4000) : undefined);
  const spec = { w: clamp(t.w), h: clamp(t.h), fit: t.fit ?? "cover", format: t.format, q: Math.min(Math.max(t.q ?? 80, 1), 100) };
  // A cover crop with a focal point keeps that point in frame instead of the centre.
  const focal = spec.fit === "cover" && spec.w && spec.h && row.focal_x !== null && row.focal_y !== null && row.width && row.height ? { x: row.focal_x as number, y: row.focal_y as number } : null;
  const cacheFile = join(resolve(config.mediaDir), ".cache", String(id), `${spec.w ?? 0}x${spec.h ?? 0}_${spec.fit}_${spec.q}${focal ? `_f${focal.x.toFixed(3)}-${focal.y.toFixed(3)}` : ""}.${spec.format ?? "orig"}`);
  const mime = spec.format ? `image/${spec.format}` : row.mime;
  if (existsSync(cacheFile)) return { body: readFileSync(cacheFile), mime };
  let img = sharp(await adapterFor(row.driver).get(row.storage_key)).rotate();
  if (focal) {
    // Largest window with the target aspect ratio, centred on the focal point and kept inside the image.
    const W = row.width as number;
    const H = row.height as number;
    const ratio = spec.w! / spec.h!;
    const cw = Math.min(W, Math.round(H * ratio));
    const ch = Math.min(H, Math.round(W / ratio));
    const left = Math.round(Math.min(Math.max(focal.x * W - cw / 2, 0), W - cw));
    const top = Math.round(Math.min(Math.max(focal.y * H - ch / 2, 0), H - ch));
    img = sharp(await img.toBuffer()).extract({ left, top, width: cw, height: ch });
  }
  if (spec.w || spec.h) img = img.resize({ width: spec.w, height: spec.h, fit: spec.fit, withoutEnlargement: true });
  if (spec.format) img = img.toFormat(spec.format, { quality: spec.q });
  const body = await img.toBuffer();
  mkdirSync(dirname(cacheFile), { recursive: true });
  writeFileSync(cacheFile, body);
  return { body, mime };
}
