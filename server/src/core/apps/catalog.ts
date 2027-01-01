import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "../../config.js";
import { getAll } from "../../lib/db/index.js";
import { HttpError } from "../types.js";
import { parseManifest, type AppManifest } from "./manifest.js";
import { appDir, market, marketImage } from "./market.js";
import type { AppModule } from "./services.js";

/**
 * The apps whose files are on this server (the first one with an id wins, so a project can override one):
 *   project   extensions/apps/<folder>/: your own, or one you are developing
 *   npm       dependencies of the project named stingray-app-* or @scope/stingray-app-*
 *   catalog   installed from the online catalog (market.ts) into data/apps/<id>/<version>/
 * Listing reads app.json only: no code of an app runs before it is installed.
 */

export interface CatalogEntry {
  manifest: AppManifest;
  source: "project" | "npm" | "catalog";
  dir: string;
}

const NPM_NAME = /^(@[\w.-]+\/)?stingray-app-[\w.-]+$/;

const folders = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith("."))
        .map((d) => join(dir, d.name))
    : [];

function npmFolders(): string[] {
  const file = resolve("package.json");
  if (!existsSync(file)) return [];
  let names: string[] = [];
  try {
    names = Object.keys(JSON.parse(readFileSync(file, "utf8")).dependencies ?? {}).filter((n) => NPM_NAME.test(n));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    // node_modules may be higher up (workspaces).
    for (let dir = process.cwd(); ; dir = dirname(dir)) {
      const found = join(dir, "node_modules", name);
      if (existsSync(found)) return [found];
      if (dirname(dir) === dir) return [];
    }
  });
}

export async function catalog() {
  const apps = new Map<string, CatalogEntry>();
  const problems: { dir: string; error: string }[] = [];
  const add = (dir: string, source: CatalogEntry["source"]) => {
    try {
      const file = join(dir, "app.json");
      if (!existsSync(file)) throw new Error("app.json is missing");
      const manifest = parseManifest(JSON.parse(readFileSync(file, "utf8")));
      if (!apps.has(manifest.id)) apps.set(manifest.id, { manifest, source, dir });
    } catch (error) {
      problems.push({ dir, error: (error as Error).message });
    }
  };
  for (const d of folders(resolve(config.extensionsDir, "apps"))) add(d, "project");
  for (const d of npmFolders()) add(d, "npm");
  for (const { id, version } of await getAll<{ id: string; version: string }>(`SELECT id, version FROM _sr_apps`)) {
    const dir = appDir(id, version);
    if (!apps.has(id) && existsSync(dir)) add(dir, "catalog");
  }
  return { apps, problems };
}

export async function findApp(id: string): Promise<CatalogEntry> {
  const entry = (await catalog()).apps.get(id);
  if (!entry) throw new HttpError(404, `App not found: ${id}`);
  return entry;
}

const modules = new Map<string, Promise<AppModule>>();

/** The code of an app. A new version, or an edited index.js, is loaded afresh without a restart. */
export async function loadModule(entry: CatalogEntry): Promise<AppModule> {
  const { name, version, connect } = entry.manifest;
  const file = ["index.js", "index.mjs", "index.ts"].map((f) => join(entry.dir, f)).find((f) => existsSync(f));
  if (!file) throw new Error(`${name}: index.js is missing`);
  const url = `${pathToFileURL(file).href}?v=${encodeURIComponent(version)}-${statSync(file).mtimeMs}`;
  let mod = modules.get(url);
  if (!mod) {
    mod = (async () => {
      const app = (await import(url)).default;
      if (typeof app?.run !== "function") throw new Error(`${name}: index.js must default-export { run }`);
      if (connect && typeof app.connect !== "function") throw new Error(`${name}: app.json has "connect" but index.js has no connect()`);
      return app as AppModule;
    })();
    modules.set(url, mod);
    mod.catch(() => modules.delete(url));
  }
  return mod;
}

const MIME: Record<string, string> = { ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };

/** An image of an app: only the ones its manifest names, only from inside its folder. */
export async function appAsset(id: string, path: string) {
  const mime = MIME[extname(path).toLowerCase()];
  const local = (await catalog()).apps.get(id);
  const offered = local ? undefined : (await market()).apps.get(id);
  const manifest = (local ?? offered)?.manifest;
  if (!manifest || !mime || ![manifest.icon, ...manifest.screenshots].includes(path)) throw new HttpError(404, "Not found");
  if (offered) return { body: await marketImage(offered, path), mime };
  const file = join(local!.dir, path);
  if (!existsSync(file) || !realpathSync(file).startsWith(realpathSync(local!.dir) + sep)) throw new HttpError(404, "Not found");
  return { body: readFileSync(file), mime };
}
