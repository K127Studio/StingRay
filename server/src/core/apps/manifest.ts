import { hasModel } from "../registry.js";
import { HttpError, type FieldType } from "../types.js";

/**
 * An app is a folder with two files: app.json (what it is, what it needs: read here, never executed)
 * and index.js (the code: loaded only once the app is installed). Apps know nothing about the data
 * models: an admin connects an installed app to a model, picks the events and maps the options.
 */

export const APP_EVENTS = ["beforeCreate", "beforeUpdate", "beforeDelete", "afterCreate", "afterUpdate", "afterDelete", "afterPublish", "afterUnpublish"] as const;
export type AppEvent = (typeof APP_EVENTS)[number];

export interface AppInput {
  key: string;
  label: string;
  /** secret: settings only (stored encrypted). field, fields, locales: connection options only, picked from the model. */
  type: "text" | "textarea" | "number" | "boolean" | "select" | "multiselect" | "url" | "email" | "color" | "json" | "model" | "secret" | "field" | "fields" | "locales";
  help?: string;
  placeholder?: string;
  /** text, textarea: names offered as {{name}} buttons, before the fields of the connected model. The app replaces them. */
  variables?: string[];
  /** Heading shown above the first input of a group. */
  group?: string;
  /** Asked only while other inputs of the same form have these values: { "mode": "advanced" } or { "mode": ["a", "b"] }. */
  showIf?: Record<string, unknown>;
  required?: boolean;
  default?: unknown;
  /** select, multiselect */
  options?: { value: string; label: string }[];
  /** field, fields: which fields of the model can be picked. */
  fieldTypes?: FieldType[];
  translatable?: boolean;
  /** field: also the columns of belongsTo relations. */
  relations?: boolean;
  /** field, fields, locales: pick from the model chosen in this other option (type "model") instead of the connected one. */
  of?: string;
  /** number */
  min?: number;
  max?: number;
  /** Connection options only: asked just when one of these events is picked. */
  events?: AppEvent[];
}

export interface AppPermissions {
  /** Hosts the app may call: "api.example.com", "*.example.com", "*", or "{settings.key}" for the host of a url setting. */
  network: string[];
  records: "none" | "read" | "write";
  email: boolean;
  media: boolean;
  /** Write and translate with the AI of Settings → AI. */
  ai: boolean;
  /** Who made the request: IP address, device, account. */
  request: boolean;
}

export interface AppManifest {
  id: string;
  name: string;
  version: string;
  summary: string;
  description: string;
  author: string;
  homepage?: string;
  category: string;
  /** Image paths inside the app folder. */
  icon?: string;
  screenshots: string[];
  /** Colour behind the app's icon and title; two colours make a gradient. */
  background: string[];
  /** Buttons to the vendor's site. */
  links: { label: string; url: string }[];
  /** Shown before installing. Payment happens on the vendor's site, never in Stingray. */
  pricing: { type: "free" | "paid" | "freemium"; label?: string; url?: string };
  /** Sign up or sign in on the vendor's site and bring back a token: see connect.ts. */
  connect?: { label: string; url: string; help?: string; params: Record<string, string>; saves: string[]; manual: boolean };
  /** Oldest Stingray version it works with. */
  minEngine?: string;
  permissions: AppPermissions;
  /** One set per installation: API keys, model names… */
  settings: AppInput[];
  events: AppEvent[];
  defaultEvents: AppEvent[];
  /** Which models it can be connected to. */
  requires: { i18n?: boolean; drafts?: boolean };
  /** One set per connected model. */
  options: AppInput[];
  timeoutMs: number;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const IMAGE = /^[\w-][\w./-]*\.(svg|png|jpe?g|webp)$/i;
const HOST = /^(\*|(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*|\{settings\.\w+\})$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const COMMON = ["text", "textarea", "number", "boolean", "select", "multiselect", "url", "email", "color", "json", "model"];

/** < 0 when a is older than b. Pre-release tags are ignored. */
export function compareVersions(a: string, b: string) {
  const [x, y] = [a, b].map((v) => (SEMVER.exec(v) ?? []).slice(1, 4).map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

function inputs(raw: unknown, where: string, allowed: string[]): AppInput[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${where} must be a list`);
  const seen = new Set<string>();
  return raw.map((f: any) => {
    if (!KEY.test(f?.key ?? "") || seen.has(f.key)) throw new Error(`${where}: invalid or repeated key "${f?.key}"`);
    seen.add(f.key);
    if (!allowed.includes(f.type)) throw new Error(`${where}.${f.key}: type must be one of ${allowed.join(", ")}`);
    if ((f.type === "select" || f.type === "multiselect") && !(Array.isArray(f.options) && f.options.length)) throw new Error(`${where}.${f.key}: a select needs options`);
    if (f.variables !== undefined && !(Array.isArray(f.variables) && f.variables.every((v: unknown) => typeof v === "string"))) throw new Error(`${where}.${f.key}: "variables" must be a list of names`);
    if (f.of !== undefined && !raw.some((x: any) => x?.key === f.of && x.type === "model")) throw new Error(`${where}.${f.key}: "of" must name an input of type model`);
    for (const other of Object.keys(f.showIf ?? {})) if (!raw.some((x: any) => x?.key === other && x.key !== f.key && x.type !== "secret")) throw new Error(`${where}.${f.key}: showIf names an unknown input "${other}"`);
    return { ...f, label: String(f.label ?? f.key) };
  });
}

function webAddress(value: unknown, where: string) {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) throw new Error(`${where} must be an https address`);
  return url.href;
}

/** Checks app.json and fills the defaults; throws a plain Error that says what is wrong. */
export function parseManifest(raw: any): AppManifest {
  if (!raw || typeof raw !== "object") throw new Error("app.json must be an object");
  const text = (k: string, fallback?: string) => {
    const v = raw[k] ?? fallback;
    if (typeof v !== "string" || !v.trim()) throw new Error(`"${k}" is required`);
    return v.trim();
  };
  const id = text("id");
  if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(id)) throw new Error(`"id" must be lowercase letters, digits and dashes`);
  const version = text("version");
  if (!SEMVER.test(version)) throw new Error(`"version" must look like 1.0.0`);
  if (raw.minEngine !== undefined && !SEMVER.test(raw.minEngine)) throw new Error(`"minEngine" must look like 1.0.0`);
  if (raw.homepage !== undefined) webAddress(raw.homepage, `"homepage"`);

  const background = raw.background === undefined ? [] : [raw.background].flat();
  if (background.length > 2 || background.some((c) => typeof c !== "string" || !COLOR.test(c))) throw new Error(`"background" must be one or two colours like #0e7490`);
  if (raw.links !== undefined && !Array.isArray(raw.links)) throw new Error(`"links" must be a list`);
  const links = (raw.links ?? []).map((l: any) => ({ label: String(l?.label ?? "Open"), url: webAddress(l?.url, "links.url") }));
  const pricing = { type: raw.pricing?.type ?? "free", label: raw.pricing?.label, url: raw.pricing?.url === undefined ? undefined : webAddress(raw.pricing.url, "pricing.url") };
  if (!["free", "paid", "freemium"].includes(pricing.type)) throw new Error(`"pricing.type" must be free, paid or freemium`);

  const images = [raw.icon, ...(raw.screenshots ?? [])].filter((x) => x !== undefined);
  for (const i of images) if (typeof i !== "string" || !IMAGE.test(i) || i.includes("..")) throw new Error(`Invalid image path: ${i}`);

  const p = raw.permissions ?? {};
  const network = p.network ?? [];
  if (!Array.isArray(network) || network.some((h: unknown) => typeof h !== "string" || !HOST.test(h))) throw new Error(`"permissions.network" must be a list of host names`);
  const records = p.records ?? "none";
  if (!["none", "read", "write"].includes(records)) throw new Error(`"permissions.records" must be none, read or write`);

  const events = raw.events ?? [];
  if (!Array.isArray(events) || !events.length || events.some((e: any) => !APP_EVENTS.includes(e))) throw new Error(`"events" must list at least one of: ${APP_EVENTS.join(", ")}`);
  const defaultEvents = raw.defaultEvents ?? events;
  if (!Array.isArray(defaultEvents) || defaultEvents.some((e: any) => !events.includes(e))) throw new Error(`"defaultEvents" must be part of "events"`);

  const settings = inputs(raw.settings, "settings", [...COMMON, "secret"]);
  for (const h of network) {
    const key = /^\{settings\.(\w+)\}$/.exec(h)?.[1];
    if (key && settings.find((f) => f.key === key)?.type !== "url") throw new Error(`permissions.network: "${key}" must be a setting of type url`);
  }
  let connect: AppManifest["connect"];
  if (raw.connect) {
    const { label, url, help, params = {}, saves, manual } = raw.connect;
    if (!Array.isArray(saves) || !saves.length || saves.some((k: any) => !settings.some((f) => f.key === k))) throw new Error(`"connect.saves" must list the settings it fills in`);
    for (const [k, v] of Object.entries(params)) {
      if (typeof v !== "string") throw new Error(`connect.params.${k} must be text`);
      // It ends up in an address: browser history, logs.
      for (const [, key] of v.matchAll(/\{settings\.(\w+)\}/g)) if (!settings.some((f) => f.key === key && f.type !== "secret")) throw new Error(`connect.params.${k}: "${key}" must be a setting that is not secret`);
    }
    connect = { label: String(label ?? "Connect"), url: webAddress(url, "connect.url"), help, params: params as Record<string, string>, saves, manual: manual === true };
  }

  const options = inputs(raw.options, "options", [...COMMON, "field", "fields", "locales"]);
  for (const o of options) if (o.events !== undefined && (!Array.isArray(o.events) || !o.events.length || o.events.some((e) => !events.includes(e)))) throw new Error(`options.${o.key}: "events" must be part of the app's events`);

  return {
    id,
    name: text("name"),
    version,
    summary: text("summary"),
    description: text("description", raw.summary),
    author: text("author", "Unknown"),
    homepage: raw.homepage,
    category: text("category", "Other"),
    icon: raw.icon,
    screenshots: raw.screenshots ?? [],
    background,
    links,
    pricing,
    connect,
    minEngine: raw.minEngine,
    permissions: { network, records, email: p.email === true, media: p.media === true, ai: p.ai === true, request: p.request === true },
    settings,
    events,
    defaultEvents,
    requires: { i18n: raw.requires?.i18n === true, drafts: raw.requires?.drafts === true },
    options,
    timeoutMs: Math.min(Math.max(Number(raw.timeoutMs) || 60_000, 1000), 300_000),
  };
}

/** Whether an input is asked, given the other values of its form and (options) the events picked. */
export function isAsked(f: AppInput, all: AppInput[], values: Record<string, unknown>, events?: AppEvent[]) {
  if (f.events && events && !f.events.some((e) => events.includes(e))) return false;
  return Object.entries(f.showIf ?? {}).every(([key, wanted]) => {
    const value = values?.[key] ?? all.find((x) => x.key === key)?.default ?? null;
    return Array.isArray(wanted) ? wanted.includes(value) : value === wanted;
  });
}

/** One plain value (everything but secrets and what depends on a model), checked against its input. */
export function cleanValue(f: AppInput, value: unknown): unknown {
  const v = value === undefined || value === null || value === "" ? f.default : value;
  if (v === undefined || v === null || v === "") {
    if (f.required) throw new HttpError(400, `${f.label} is required`);
    return null;
  }
  if (f.type === "boolean") return v === true;
  if (f.type === "number") {
    if (!Number.isFinite(Number(v))) throw new HttpError(400, `${f.label} must be a number`);
    if (Number(v) < (f.min ?? -Infinity)) throw new HttpError(400, `${f.label} must be at least ${f.min}`);
    if (Number(v) > (f.max ?? Infinity)) throw new HttpError(400, `${f.label} must be at most ${f.max}`);
    return Number(v);
  }
  if (f.type === "select" && !f.options!.some((o) => o.value === v)) throw new HttpError(400, `${f.label}: pick one of the options`);
  if (f.type === "multiselect") {
    const list = [v].flat();
    if (list.some((x) => !f.options!.some((o) => o.value === x))) throw new HttpError(400, `${f.label}: pick from the options`);
    if (f.required && !list.length) throw new HttpError(400, `${f.label} is required`);
    return list;
  }
  if (f.type === "json") {
    if (typeof v !== "string") return v;
    try {
      return JSON.parse(v);
    } catch {
      throw new HttpError(400, `${f.label} is not valid JSON`);
    }
  }
  if (f.type === "url" && !(URL.canParse(String(v)) && /^https?:$/.test(new URL(String(v)).protocol))) throw new HttpError(400, `${f.label} must be a web address`);
  if (f.type === "email" && !/^[^\s@]+@[^\s@]+$/.test(String(v))) throw new HttpError(400, `${f.label} must be an email address`);
  if (f.type === "color" && !COLOR.test(String(v))) throw new HttpError(400, `${f.label} must be a colour like #0e7490`);
  if (f.type === "model" && !hasModel(String(v))) throw new HttpError(400, `${f.label}: there is no model "${v}"`);
  return String(v);
}

/** What `next` asks for that `granted` does not cover. */
export function newPermissions(granted: AppPermissions, next: AppPermissions): string[] {
  const rank = { none: 0, read: 1, write: 2 };
  return [
    ...next.network.filter((h) => !granted.network.includes(h)).map((h) => `network:${h}`),
    ...(rank[next.records] > rank[granted.records] ? [`records:${next.records}`] : []),
    ...(next.email && !granted.email ? ["email"] : []),
    ...(next.media && !granted.media ? ["media"] : []),
    ...(next.ai && !granted.ai ? ["ai"] : []),
    ...(next.request && !granted.request ? ["request"] : []),
  ];
}
