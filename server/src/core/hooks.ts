import { readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { appStore } from "./requestinfo.js";
import type { StingrayServices } from "./services.js";
import type { RequestContext, ModelDef } from "./types.js";

export type BeforeHook = "beforeCreate" | "beforeUpdate" | "beforeDelete" | "beforeQuery";
export type AfterHook = "afterCreate" | "afterUpdate" | "afterDelete" | "afterQuery";
export type HookName = BeforeHook | AfterHook;

export interface HookEvent {
  model: ModelDef;
  ctx: RequestContext;
  /** create/update: the incoming data, mutable. */
  data?: Record<string, any>;
  /** update/delete: the record id. */
  id?: string | number;
  /** update/delete: the record before the change. */
  previous?: Record<string, any> | null;
  /** after*: the result. */
  result?: any;
  /** beforeQuery/afterQuery: the query payload, mutable. */
  query?: Record<string, any>;
  /** The id of the app that is writing; missing when it is a person, an API key or an extension. */
  app?: string;
}

/** The second argument is what endpoints get too: records, email, media library, AI, apps… */
export type HookFn = (event: HookEvent, services: StingrayServices) => void | Promise<void> | Record<string, any> | Promise<Record<string, any> | void>;

export interface HookModule {
  /** Model name, or "*" for every model. */
  model: string;
  beforeCreate?: HookFn;
  beforeUpdate?: HookFn;
  beforeDelete?: HookFn;
  beforeQuery?: HookFn;
  afterCreate?: HookFn;
  afterUpdate?: HookFn;
  afterDelete?: HookFn;
  afterQuery?: HookFn;
}

let services: StingrayServices;
/** Given by the server at start, before any request: this module cannot import them, they use it. */
export const provideServices = (given: StingrayServices) => void (services = given);

const HOOK_NAMES: HookName[] = ["beforeCreate", "beforeUpdate", "beforeDelete", "beforeQuery", "afterCreate", "afterUpdate", "afterDelete", "afterQuery"];
const registry = new Map<string, Map<HookName, { fn: HookFn; source: string }[]>>();

export function defineHooks(mod: HookModule): HookModule {
  return mod;
}

export function registerHooks(mod: HookModule, source = "inline") {
  if (!registry.has(mod.model)) registry.set(mod.model, new Map());
  const byName = registry.get(mod.model)!;
  for (const name of HOOK_NAMES) {
    const fn = mod[name];
    if (typeof fn !== "function") continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name)!.push({ fn, source });
  }
}

const handlers = (model: string, name: HookName) => [...(registry.get("*")?.get(name) ?? []), ...(registry.get(model)?.get(name) ?? [])];

/** Blocking: an error thrown here aborts the operation and becomes the HTTP response. */
export async function runBefore(name: BeforeHook, event: HookEvent) {
  event.app = appStore.getStore();
  for (const { fn } of handlers(event.model.name, name)) {
    const returned = await fn(event, services);
    if (returned && typeof returned === "object") {
      if (name === "beforeQuery") event.query = returned as any;
      else event.data = returned as any;
    }
  }
  return event;
}

/** Non-blocking: runs after the response, errors are only logged. */
export function runAfter(name: AfterHook, event: HookEvent) {
  const list = handlers(event.model.name, name);
  if (!list.length) return;
  event.app = appStore.getStore();
  setImmediate(async () => {
    for (const { fn, source } of list) {
      try {
        await fn(event, services);
      } catch (error) {
        console.error(`[stingray] ${name} hook from ${source} failed:`, error);
      }
    }
  });
}

export function listHooks() {
  const out: { model: string; hook: HookName; source: string }[] = [];
  for (const [model, byName] of registry) for (const [hook, list] of byName) for (const { source } of list) out.push({ model, hook, source });
  return out;
}

/** Loads every file in extensions/hooks: each default-exports a HookModule (or an array). */
export async function loadHookFiles(dir: string) {
  const full = resolve(dir, "hooks");
  if (!existsSync(full)) return;
  for (const file of readdirSync(full).filter((f) => /\.(ts|js|mjs)$/.test(f) && !f.endsWith(".d.ts"))) {
    try {
      const mod = await import(pathToFileURL(join(full, file)).href);
      const list: HookModule[] = Array.isArray(mod.default) ? mod.default : [mod.default];
      for (const m of list) if (m?.model) registerHooks(m, `hooks/${file}`);
    } catch (error) {
      console.error(`[stingray] could not load hooks/${file}:`, error);
    }
  }
}
