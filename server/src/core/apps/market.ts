import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { config } from "../../config.js";
import { HttpError } from "../types.js";
import { parseManifest, type AppManifest } from "./manifest.js";

/**
 * The online catalog. A registry is a JSON file that lists apps: the manifest of each one, where its
 * files are, and the SHA-256 of every file. The files can live anywhere (the registry's own repository
 * or a vendor's): what does not match its hash is refused, so nobody can swap reviewed code later.
 */

export interface RegistryApp {
  manifest: AppManifest;
  /** Folder of the app's files, ending with "/". */
  base: string;
  files: { path: string; sha256: string }[];
  registry: string;
  /** Made by the people behind the registry, not by a third party. */
  official: boolean;
}

const TTL_MS = 10 * 60_000;
const MAX_REGISTRY = 5 * 1024 * 1024;
const MAX_FILE = 5 * 1024 * 1024;
const MAX_TOTAL = 20 * 1024 * 1024;
const MAX_FILES = 200;
const PATH = /^[\w-][\w.-]*(\/[\w-][\w.-]*)*$/;

/** https, or http on this machine (tests, developing a registry). */
export const isSafeUrl = (url: URL) => url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname));

async function download(address: string, max: number): Promise<Buffer> {
  if (!isSafeUrl(new URL(address))) throw new Error(`${address} must use https`);
  const res = await fetch(address, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok || !res.body) throw new Error(`${new URL(address).hostname} answered ${res.status}`);
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += part.length) > max) throw new Error(`${address} is too large`);
    parts.push(part);
  }
  return Buffer.concat(parts);
}

function parseEntry(raw: any, registryUrl: string, registry: string): RegistryApp {
  const manifest = parseManifest(raw?.manifest);
  const base = new URL(raw.base, registryUrl);
  if (!isSafeUrl(base) || !base.pathname.endsWith("/")) throw new Error(`${manifest.id}: "base" must be an https folder ending with /`);
  const files = raw.files;
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) throw new Error(`${manifest.id}: "files" must list 1 to ${MAX_FILES} files`);
  for (const f of files) if (!PATH.test(f?.path ?? "") || !/^[0-9a-f]{64}$/.test(f?.sha256 ?? "")) throw new Error(`${manifest.id}: invalid file ${f?.path}`);
  return { manifest, base: base.href, files: files.map(({ path, sha256 }: any) => ({ path, sha256 })), registry, official: raw.official === true };
}

interface Loaded {
  apps: RegistryApp[];
  problems: { dir: string; error: string }[];
}
const lastGood = new Map<string, Loaded>();

async function loadRegistry(url: string): Promise<Loaded> {
  try {
    const json = JSON.parse((await download(url, MAX_REGISTRY)).toString("utf8"));
    if (!Array.isArray(json?.apps)) throw new Error("not an app registry");
    const loaded: Loaded = { apps: [], problems: [] };
    for (const raw of json.apps) {
      try {
        loaded.apps.push(parseEntry(raw, url, String(json.name ?? new URL(url).hostname)));
      } catch (error) {
        loaded.problems.push({ dir: url, error: (error as Error).message });
      }
    }
    lastGood.set(url, loaded);
    return loaded;
  } catch (error) {
    const problem = { dir: url, error: `The catalog could not be loaded: ${(error as Error).message}` };
    return { apps: lastGood.get(url)?.apps ?? [], problems: [problem] };
  }
}

let cached: { at: number; result: Promise<{ apps: Map<string, RegistryApp>; problems: Loaded["problems"] }> } | null = null;

/** Every app of every registry; when two offer the same id, the first registry wins. */
export function market(refresh = false) {
  if (!cached || refresh || Date.now() - cached.at > TTL_MS) {
    const result = Promise.all(config.appRegistries.map(loadRegistry)).then((all) => {
      const apps = new Map<string, RegistryApp>();
      for (const a of all.flatMap((l) => l.apps)) if (!apps.has(a.manifest.id)) apps.set(a.manifest.id, a);
      const problems = all.flatMap((l) => l.problems);
      // Do not wait ten minutes to try again after a failure.
      if (problems.length && cached) cached.at = Date.now() - TTL_MS + 30_000;
      return { apps, problems };
    });
    cached = { at: Date.now(), result };
  }
  return cached.result;
}

async function fetchFile(app: RegistryApp, path: string) {
  const file = app.files.find((f) => f.path === path);
  if (!file) throw new HttpError(404, "Not found");
  let body: Buffer;
  try {
    body = await download(new URL(path, app.base).href, MAX_FILE);
  } catch (error) {
    throw new HttpError(502, `${app.manifest.name}: ${(error as Error).message}`);
  }
  if (createHash("sha256").update(body).digest("hex") !== file.sha256) throw new HttpError(502, `${app.manifest.name}: ${path} is not the file the catalog lists. Try again in a few minutes`);
  return body;
}

const images = new Map<string, Buffer>();
/** An image of an app that is not installed, passed on by this server and kept in memory. */
export async function marketImage(app: RegistryApp, path: string) {
  const key = app.files.find((f) => f.path === path)?.sha256 ?? "";
  const known = images.get(key);
  if (known) return known;
  const body = await fetchFile(app, path);
  if (images.size >= 50) images.delete(images.keys().next().value!);
  images.set(key, body);
  return body;
}

export const appDir = (id: string, version = "") => resolve(config.appsDir, id, version);

/** Downloads and checks every file, then puts them in place in one step. */
export async function downloadApp(app: RegistryApp) {
  const { id, version } = app.manifest;
  const tmp = resolve(config.appsDir, `.tmp-${id}-${Date.now()}`);
  try {
    let total = 0;
    for (let i = 0; i < app.files.length; i += 8) {
      const batch = app.files.slice(i, i + 8);
      const bodies = await Promise.all(batch.map((f) => fetchFile(app, f.path)));
      for (const [j, body] of bodies.entries()) {
        if ((total += body.length) > MAX_TOTAL) throw new HttpError(422, `${app.manifest.name} is too large`);
        const to = join(tmp, batch[j].path);
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, body);
      }
    }
    writeFileSync(join(tmp, "package.json"), '{ "type": "module" }\n');
    const dir = appDir(id, version);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    mkdirSync(dirname(dir), { recursive: true });
    renameSync(tmp, dir);
    return dir;
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}
