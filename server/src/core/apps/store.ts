import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../../paths.js";
import { getAll, database, getOne, now, run, insert, transaction } from "../../lib/db/index.js";
import { createTables } from "../system.js";
import { getModel, hasModel, listModels } from "../registry.js";
import { applySecret, decryptSecret, encryptSecret, secretState, type SecretInput, type SecretState } from "../secret.js";
import { HttpError, type ModelDef } from "../types.js";
import { catalog, findApp, loadModule, type CatalogEntry } from "./catalog.js";
import { cleanConditions, type Conditions } from "../conditions.js";
import { cleanValue, compareVersions, isAsked, newPermissions, parseManifest, type AppEvent, type AppInput, type AppManifest, type AppPermissions } from "./manifest.js";
import { appDir, downloadApp, market, type RegistryApp } from "./market.js";

/** Installed apps, their settings (secrets encrypted) and the models they are connected to. */

export interface InstalledApp {
  id: string;
  version: string;
  enabled: boolean;
  /** Permissions an admin accepted: what the app gets, whatever a newer version asks for. */
  granted: AppPermissions;
  /** As stored: secrets still encrypted. */
  settings: Record<string, any>;
  installed_at: string;
  updated_at: string;
}

export interface AppConnection {
  id: number;
  app_id: string;
  model: string;
  events: AppEvent[];
  options: Record<string, any>;
  /** Only the events of records that match: see conditions.ts. */
  conditions: Conditions | null;
  /** What a failing before* event does: save anyway, or refuse the operation. */
  on_error: "continue" | "block";
  enabled: boolean;
}

export async function bootstrapAppTables() {
  await createTables(`
    CREATE TABLE IF NOT EXISTS _sr_apps (
      id TEXT PRIMARY KEY,
      version TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      granted TEXT NOT NULL,
      settings TEXT NOT NULL,
      installed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS _sr_app_connections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      app_id TEXT NOT NULL REFERENCES _sr_apps(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      events TEXT NOT NULL,
      options TEXT NOT NULL,
      on_error TEXT NOT NULL DEFAULT 'continue',
      enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS _sr_app_connections_model ON _sr_app_connections(model);
    CREATE TABLE IF NOT EXISTS _sr_app_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      app_id TEXT NOT NULL REFERENCES _sr_apps(id) ON DELETE CASCADE,
      connection_id INTEGER NOT NULL REFERENCES _sr_app_connections(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      record_id TEXT,
      event TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      payload TEXT,
      chain TEXT NOT NULL DEFAULT '[]',
      log TEXT NOT NULL DEFAULT '[]',
      error TEXT,
      duration_ms INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS _sr_app_notes (
      app_id TEXT NOT NULL REFERENCES _sr_apps(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      record_id TEXT NOT NULL,
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (app_id, model, record_id)
    );
    CREATE INDEX IF NOT EXISTS _sr_app_runs_due ON _sr_app_runs(status, next_attempt_at);
    CREATE INDEX IF NOT EXISTS _sr_app_runs_record ON _sr_app_runs(connection_id, record_id, id);
    CREATE INDEX IF NOT EXISTS _sr_app_runs_app ON _sr_app_runs(app_id, id);
  `);
  await database.addColumn("_sr_app_connections", "conditions", "TEXT");
}

const decodeApp = (r: any): InstalledApp => ({ ...r, enabled: !!r.enabled, granted: JSON.parse(r.granted), settings: JSON.parse(r.settings) });
const decodeConnection = (r: any): AppConnection => ({ ...r, enabled: !!r.enabled, events: JSON.parse(r.events), options: JSON.parse(r.options), conditions: r.conditions ? JSON.parse(r.conditions) : null });

export async function getInstalled(id: string): Promise<InstalledApp> {
  const row = await getOne(`SELECT * FROM _sr_apps WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, `App not installed: ${id}`);
  return decodeApp(row);
}

/** Active connections of a model for one event, oldest first. */
export async function connectionsFor(model: string, event: AppEvent): Promise<AppConnection[]> {
  return (await getAll(`SELECT c.* FROM _sr_app_connections c JOIN _sr_apps a ON a.id = c.app_id WHERE c.model = ? AND c.enabled = 1 AND a.enabled = 1 ORDER BY c.id`, [model]))
    .map(decodeConnection)
    .filter((c) => c.events.includes(event));
}

export async function getConnection(id: number): Promise<AppConnection> {
  const row = await getOne(`SELECT * FROM _sr_app_connections WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, "Connection not found");
  return decodeConnection(row);
}

/** All the connections of an app, oldest first. */
export const listConnections = async (appId: string): Promise<AppConnection[]> => (await getAll(`SELECT * FROM _sr_app_connections WHERE app_id = ? ORDER BY id`, [appId])).map(decodeConnection);

/* ----------------------------------------------------------------- settings */

/** Settings as the app sees them (secrets in plain text), and the required ones still empty. */
export function resolveSettings(manifest: AppManifest, stored: Record<string, any>) {
  const values: Record<string, any> = {};
  const missing: string[] = [];
  const secrets: string[] = [];
  for (const f of manifest.settings) {
    const v = f.type === "secret" ? decryptSecret(stored[f.key]) : (stored[f.key] ?? f.default ?? null);
    values[f.key] = v;
    if (f.type === "secret" && v) secrets.push(v);
    if (f.required && (v === null || v === "") && isAsked(f, manifest.settings, stored)) missing.push(f.label);
  }
  return { values, missing, secrets };
}

/** The settings of an app without its secrets, or null when it is not installed. */
export async function readSettings(id: string): Promise<Record<string, unknown> | null> {
  const manifest = (await catalog()).apps.get(id)?.manifest;
  if (!manifest || !await getOne(`SELECT 1 FROM _sr_apps WHERE id = ?`, [id])) return null;
  const { settings } = await getInstalled(id);
  return Object.fromEntries(manifest.settings.filter((f) => f.type !== "secret").map((f) => [f.key, settings[f.key] ?? f.default ?? null]));
}

export async function saveSettings(id: string, input: { values?: Record<string, unknown>; secrets?: Record<string, SecretInput> }) {
  const { manifest } = await findApp(id);
  const { settings } = await getInstalled(id);
  const next: Record<string, unknown> = {};
  for (const f of manifest.settings) {
    // A required field may stay empty for now: the app is then listed as needing setup and does not run.
    next[f.key] = f.type === "secret" ? applySecret(settings[f.key], input.secrets?.[f.key]) : cleanValue({ ...f, required: false }, input.values?.[f.key]);
  }
  await run(`UPDATE _sr_apps SET settings = ?, updated_at = ? WHERE id = ?`, [next, now(), id]);
}

/** Values an app saves itself (connect(), renewed tokens). Returns the secrets among them. */
export async function patchSettings(id: string, values: Record<string, unknown>, allowed?: string[]): Promise<string[]> {
  const { manifest } = await findApp(id);
  return transaction(async () => {
    await database.lock(`app:${id}`);
    const next = { ...(await getInstalled(id)).settings };
    const secrets: string[] = [];
    for (const [key, value] of Object.entries(values)) {
      const f = manifest.settings.find((x) => x.key === key);
      if (!f || (allowed && !allowed.includes(key))) throw new HttpError(400, `${manifest.name} tried to save "${key}", which app.json does not allow`);
      if (f.type === "secret") {
        const plain = value === null || value === undefined ? "" : String(value);
        next[key] = plain ? encryptSecret(plain) : "";
        if (plain) secrets.push(plain);
      } else next[key] = value === null ? null : cleanValue({ ...f, required: false }, value);
    }
    await run(`UPDATE _sr_apps SET settings = ?, updated_at = ? WHERE id = ?`, [next, now(), id]);
    return secrets;
  });
}

/* ----------------------------------------------------------------- install, update, remove */

const engineVersion = () => JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")).version as string;

interface Offer {
  manifest: AppManifest;
  local?: CatalogEntry;
  remote?: RegistryApp;
}

/** The version that can be installed now: the files in the project, or else the online catalog. */
async function offerOf(id: string): Promise<Offer | undefined> {
  const local = (await catalog()).apps.get(id);
  if (local && local.source !== "catalog") return { manifest: local.manifest, local };
  const remote = (await market()).apps.get(id);
  return remote && { manifest: remote.manifest, remote };
}

/** The admin accepted one version with its permissions: gets exactly that one ready, or refuses. */
async function prepare(id: string, version: unknown): Promise<CatalogEntry> {
  const offer = await offerOf(id);
  if (!offer) throw new HttpError(404, `App not found: ${id}`);
  const { manifest, remote } = offer;
  if (version !== manifest.version) throw new HttpError(409, `${manifest.name} is now at version ${manifest.version}: check it again`);
  if (manifest.minEngine && compareVersions(engineVersion(), manifest.minEngine) < 0) throw new HttpError(409, `${manifest.name} needs Stingray ${manifest.minEngine} or newer`);
  let entry = offer.local;
  try {
    if (remote) {
      const dir = await downloadApp(remote);
      const own = parseManifest(JSON.parse(readFileSync(join(dir, "app.json"), "utf8")));
      // What the admin saw is what the app gets.
      if (JSON.stringify(own) !== JSON.stringify(manifest)) throw new Error("its app.json is not the one the catalog shows");
      entry = { manifest: own, source: "catalog", dir };
    }
    await loadModule(entry!);
    return entry!;
  } catch (error) {
    if (remote && await installedVersion(id) !== manifest.version) rmSync(appDir(id, manifest.version), { recursive: true, force: true, maxRetries: 5 });
    if (error instanceof HttpError) throw error;
    throw new HttpError(422, `${manifest.name} could not be loaded: ${(error as Error).message}`);
  }
}

const installedVersion = async (id: string) => (await getOne<{ version: string }>(`SELECT version FROM _sr_apps WHERE id = ?`, [id]))?.version;

/** Deletes downloaded versions other than `keep`. Leftovers do no harm: a file in use is not an error. */
function deleteFiles(id: string, keep?: string) {
  try {
    const dir = appDir(id);
    if (!existsSync(dir)) return;
    for (const v of readdirSync(dir)) if (v !== keep) rmSync(join(dir, v), { recursive: true, force: true, maxRetries: 5 });
    if (!keep) rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    console.warn(`[stingray] apps: old files of ${id} are still there:`, (error as Error).message);
  }
}

export async function installApp(id: string, version: unknown) {
  if (await installedVersion(id)) throw new HttpError(409, `${id} is already installed`);
  const { manifest } = await prepare(id, version);
  await run(`INSERT INTO _sr_apps (id, version, enabled, granted, settings, installed_at, updated_at) VALUES (?, ?, 1, ?, '{}', ?, ?)`, [id, manifest.version, manifest.permissions, now(), now()]);
}

/** Also brings back the files of an installed app that lost them (a restored backup, a new server). */
export async function updateApp(id: string, version: unknown) {
  await getInstalled(id);
  const { manifest, source } = await prepare(id, version);
  await run(`UPDATE _sr_apps SET version = ?, granted = ?, updated_at = ? WHERE id = ?`, [manifest.version, manifest.permissions, now(), id]);
  deleteFiles(id, source === "catalog" ? manifest.version : undefined);
}

export async function setAppEnabled(id: string, enabled: boolean) {
  await getInstalled(id);
  await run(`UPDATE _sr_apps SET enabled = ?, updated_at = ? WHERE id = ?`, [enabled, now(), id]);
}

/** Settings, connections and history go; what the app wrote in the records stays. */
export async function removeApp(id: string) {
  await getInstalled(id);
  await run(`DELETE FROM _sr_apps WHERE id = ?`, [id]);
  deleteFiles(id);
}

/* ----------------------------------------------------------------- connections */

/** Why an app cannot be connected to a model, or null when it can. */
export function incompatible(manifest: AppManifest, model: ModelDef): string | null {
  if (manifest.requires.drafts && !model.drafts) return "Needs drafts & publishing";
  if (manifest.requires.i18n) {
    if (!model.i18n.enabled) return "Needs i18n turned on";
    if (!model.i18n.locales.some((l) => l !== model.i18n.defaultLocale)) return "Needs a second language";
    if (!model.fields.some((f) => f.translatable || f.perLanguage)) return "Has no translatable fields";
  }
  return null;
}

const pickable = (f: AppInput, model: ModelDef) =>
  f.type === "locales"
    ? model.i18n.locales.filter((l) => l !== model.i18n.defaultLocale)
    : [
        ...model.fields.filter((x) => x.type !== "password" && (!f.fieldTypes || f.fieldTypes.includes(x.type)) && (!f.translatable || x.translatable || x.perLanguage)).map((x) => x.name),
        ...(f.relations ? model.relations.flatMap((r) => (r.type === "belongsTo" && r.foreignKey ? [r.foreignKey] : [])) : []),
      ];

/** Options checked against the model. Not strict (at run time): what the model no longer has is dropped. */
export function cleanOptions(manifest: AppManifest, model: ModelDef, input: Record<string, unknown>, events: AppEvent[], strict = true) {
  const out: Record<string, unknown> = {};
  for (const option of manifest.options) {
    // Not asked, so it cannot be required either.
    const f = isAsked(option, manifest.options, input, events) ? option : { ...option, required: false };
    const v = input?.[f.key];
    if (f.type === "field" || f.type === "fields" || f.type === "locales") {
      const other = f.of && (input?.[f.of] ?? manifest.options.find((x) => x.key === f.of)?.default);
      const from = !f.of ? model : hasModel(String(other ?? "")) ? getModel(String(other)) : null;
      const allowed = from ? pickable(f, from) : [];
      const list = (Array.isArray(v) ? v : v ? [v] : []).map(String);
      const unknown = list.find((x) => !allowed.includes(x));
      if (strict && unknown) throw new HttpError(400, `${f.label}: "${unknown}" is not available on ${from?.name ?? "a model that does not exist"}`);
      const kept = list.filter((x) => allowed.includes(x));
      if (strict && f.required && !kept.length) throw new HttpError(400, `${f.label} is required`);
      out[f.key] = f.type === "field" ? (kept[0] ?? null) : kept;
    } else out[f.key] = strict ? cleanValue(f, v) : (v ?? f.default ?? null);
  }
  return out;
}

export async function saveConnection(appId: string, id: number | null, input: any) {
  const { manifest } = await findApp(appId);
  await getInstalled(appId);
  if (id !== null && (await getConnection(id)).app_id !== appId) throw new HttpError(404, "Connection not found");
  if (!hasModel(input?.model)) throw new HttpError(400, "Pick a model");
  const model = getModel(input.model);
  const why = incompatible(manifest, model);
  if (why) throw new HttpError(400, `${model.name}: ${why}`);
  // None picked: it runs only when somebody asks for it, from the panel or an extension.
  const events = manifest.events.filter((e) => Array.isArray(input.events) && input.events.includes(e));
  const values = [model.name, events, cleanOptions(manifest, model, input.options ?? {}, events), cleanConditions(input.conditions), input.on_error === "block" ? "block" : "continue", input.enabled !== false];
  if (id === null) {
    const newId = await insert(`INSERT INTO _sr_app_connections (app_id, model, events, options, conditions, on_error, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)`, [appId, ...values]);
    return getConnection(newId);
  }
  await run(`UPDATE _sr_app_connections SET model = ?, events = ?, options = ?, conditions = ?, on_error = ?, enabled = ? WHERE id = ?`, [...values, id]);
  return getConnection(id);
}

export async function deleteConnection(appId: string, id: number) {
  await run(`DELETE FROM _sr_app_connections WHERE id = ? AND app_id = ?`, [id, appId]);
}

/* ----------------------------------------------------------------- for the admin */

async function describeApp(id: string) {
  const current = (await catalog()).apps.get(id);
  const offer = await offerOf(id);
  const row = await getOne(`SELECT * FROM _sr_apps WHERE id = ?`, [id]);
  const manifest = (row ? (current ?? offer) : (offer ?? current))?.manifest;
  if (!manifest) throw new HttpError(404, `App not found: ${id}`);
  const remote = offer?.remote;
  const info = { manifest, source: current?.source ?? "catalog", registry: remote ? { name: remote.registry, official: remote.official, host: new URL(remote.base).hostname } : null };
  if (!row) return { ...info, installed: null };

  const app = decodeApp(row);
  const values: Record<string, unknown> = {};
  const secrets: Record<string, SecretState> = {};
  for (const f of manifest.settings) {
    if (f.type === "secret") secrets[f.key] = secretState(app.settings[f.key]);
    else values[f.key] = app.settings[f.key] ?? f.default ?? null;
  }
  const newer = offer && (!current || (offer.local ? offer.manifest.version !== app.version : compareVersions(offer.manifest.version, app.version) > 0));
  return {
    ...info,
    installed: {
      version: app.version,
      enabled: app.enabled,
      installed_at: app.installed_at,
      values,
      secrets,
      missing: resolveSettings(manifest, app.settings).missing,
      connected: !!manifest.connect && manifest.connect.saves.every((k) => !!app.settings[k]),
      /** Its files are gone, but the catalog still has it. */
      filesMissing: !current,
      update: newer ? offer.manifest : null,
      newPermissions: newer ? newPermissions(app.granted, offer.manifest.permissions) : [],
      connections: (await listConnections(app.id)).map((c) => ({ ...c, problem: hasModel(c.model) ? incompatible(manifest, getModel(c.model)) : "This model no longer exists" })),
    },
  };
}

export async function getAppDetails(id: string) {
  const app = await describeApp(id);
  return { ...app, models: listModels().map((m) => ({ name: m.name, problem: incompatible(app.manifest, m) })) };
}

export async function listApps(refresh = false) {
  const online = await market(refresh);
  const { apps, problems } = await catalog();
  const ids = [...new Set([...apps.keys(), ...online.apps.keys()])];
  // Installed, but its files are gone and nobody offers it any more: it can only be removed.
  const missing = (await getAll<{ id: string; version: string }>(`SELECT id, version FROM _sr_apps`)).filter((a) => !ids.includes(a.id));
  return { apps: await Promise.all(ids.map(describeApp)), missing, problems: [...problems, ...online.problems] };
}
