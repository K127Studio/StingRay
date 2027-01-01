import { createAi } from "../ai/index.js";
import { AiError } from "../ai/types.js";
import { getOne, now, run } from "../../lib/db/index.js";
import { sendEmail } from "../email/send.js";
import { uploadMedia } from "../media.js";
import { createRecord, deleteRecord, mergeTranslations, publishRecord, readTranslations, updateRecord } from "../mutations.js";
import { findOne, query, rawRecord, type QueryPayload } from "../query.js";
import { getModel } from "../registry.js";
import { SYSTEM_CTX, type ModelDef } from "../types.js";
import type { RequestInfo } from "../requestinfo.js";
import type { AppResult } from "./actions.js";
import type { AppEvent, AppPermissions } from "./manifest.js";
import { patchSettings } from "./store.js";

type Data = Record<string, any>;

/** What an app gets to work with. Each part checks the permissions the admin accepted. */
export interface AppServices {
  /** Like the global fetch, limited to the hosts in permissions.network. */
  fetch(url: string | URL, init?: RequestInit): Promise<Response>;
  records: {
    /** The schema of any model. */
    model(name: string): Promise<ModelDef>;
    query(model: string, payload?: QueryPayload): Promise<{ data: Data[]; meta: Data }>;
    get(model: string, id: string | number, options?: { locale?: string }): Promise<Data | null>;
    /** Stored translations by locale; pending: with the unpublished ones on top. */
    translations(model: string, id: string | number, options?: { pending?: boolean }): Promise<Record<string, Data>>;
    create(model: string, data: Data): Promise<Data>;
    /** Translations go in data._translations: { it: { title: "…" } }. */
    update(model: string, id: string | number, data: Data): Promise<Data>;
    delete(model: string, id: string | number): Promise<void>;
    publish(model: string, id: string | number): Promise<Data>;
    /** What this app remembers about a record (null at first). Nobody else reads it; deleted with the record. */
    notes(model: string, id: string | number): Promise<any>;
    setNotes(model: string, id: string | number, notes: unknown): Promise<void>;
  };
  /** The AI chosen in Settings → AI: the app does not know which one it is, and needs no key. */
  ai: ReturnType<typeof createAi>;
  email: { send(message: { to: string; subject: string; body: string; html?: string; replyTo?: string }): Promise<void> };
  /** The app's own settings, for tokens it renews itself. Read them in ctx.settings. */
  settings: { save(values: Data): Promise<void> };
  media: { upload(file: { name: string; type: string; data: Uint8Array | ArrayBuffer; alt?: string; folder?: number }): Promise<Data> };
}

export interface AppContext {
  app: { id: string; version: string };
  /** "manual" when an admin runs it on a record by hand. */
  event: AppEvent | "manual";
  model: ModelDef;
  /** null in beforeCreate. */
  id: string | number | null;
  /** after*: the record as saved (null in afterDelete: see previous). before*: the stored record (null in beforeCreate). */
  record: Data | null;
  /** The record before the change (update, publish, delete). */
  previous: Data | null;
  /** before*: the incoming data. Return { type: "set", data } from run() to change it. */
  data: Data | null;
  /** Fields whose value changes with this event. */
  changed: string[];
  settings: Data;
  options: Data;
  /** What the extension that started this run sent along; null in every other case. */
  input: any;
  /** When it happened, also when the run is late or tried again. */
  at: string;
  /** Who asked for it and from where. null without the "request" permission, or when nobody did (scheduled publishing). */
  request: RequestInfo | null;
  /** 1 on the first try. */
  attempt: number;
  /** Aborted when the app runs out of time. */
  signal: AbortSignal;
  services: AppServices;
  log(message: string): void;
  /**
   * Stops here: refuses the operation in before* events, fails without retries in the others.
   * To fail without retries but never block a save, throw an Error with `retry: false` on it.
   */
  reject(message: string): never;
}

/** What connect() gets when the admin comes back from the vendor's site. */
export interface AppConnectContext {
  /** Everything the vendor added to the address: { code } or { token }… */
  params: Record<string, string>;
  /** Vendors ask for these again when a code is exchanged for a token. */
  redirectUri: string;
  codeVerifier: string;
  settings: Data;
  services: AppServices;
  signal: AbortSignal;
}

export interface AppModule {
  /** Returns what to do: one action, a list, or nothing. */
  run(ctx: AppContext): AppResult | Promise<AppResult>;
  /** Turns what the vendor sent back into the settings named in connect.saves. */
  connect?(ctx: AppConnectContext): Data | Promise<Data>;
  /** The "Test" button next to the settings: throw, or return a message. */
  test?(ctx: Pick<AppContext, "settings" | "services" | "signal">): unknown;
}

/** Typing help for index.js. */
export const defineApp = (app: AppModule): AppModule => app;

/** Thrown by ctx.reject(). */
export class AppRejection extends Error {}
/** Trying again would not help (not set up, no permission, or the app set `retry: false` on its error). */
export class AppStop extends Error {}

export function hostAllowed(allowed: string[], host: string) {
  return allowed.some((h) => h === "*" || h === host || (h.startsWith("*.") && host.endsWith(h.slice(1))));
}

const MAX_NOTES = 200_000;
const LOCAL = ["localhost", "127.0.0.1"];

/** `secrets` is the list removed from logs and errors: secrets saved during a run are added to it. */
export function createServices(appId: string, granted: AppPermissions, signal: AbortSignal, settings: Data, secrets: string[]): AppServices {
  const hosts = granted.network.flatMap((h) => {
    const key = /^\{settings\.(\w+)\}$/.exec(h)?.[1];
    if (!key) return [h];
    return typeof settings[key] === "string" && URL.canParse(settings[key]) ? [new URL(settings[key]).hostname] : [];
  });
  const need = (ok: boolean, what: string) => {
    if (!ok) throw new AppStop(`This app has no permission to ${what}`);
  };
  const read = () => need(granted.records !== "none", "read records");
  const write = () => need(granted.records === "write", "change records");
  const ai = createAi(appId, signal);
  const withAi = async <T>(job: () => Promise<T>): Promise<T> => {
    need(granted.ai, "use the AI");
    try {
      return await job();
    } catch (error) {
      // Busy: the run is tried again. A wrong key or a switched off AI needs a person.
      if (!(error instanceof AiError)) throw error;
      throw error.retry ? new Error(error.message) : new AppStop(error.message);
    }
  };
  return {
    ai: { generate: (request) => withAi(() => ai.generate(request)), translate: (request) => withAi(() => ai.translate(request)) },
    async fetch(input, init) {
      let url = new URL(input);
      for (let hop = 0; ; hop++) {
        need(hostAllowed(hosts, url.hostname), `call ${url.hostname}`);
        need(url.protocol === "https:" || (url.protocol === "http:" && LOCAL.includes(url.hostname)), `use ${url.protocol}//`);
        const res = await fetch(url, { ...init, redirect: "manual", signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
        const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
        if (!location) return res;
        // Redirects are followed for plain reads only: every hop must be an allowed host, and the
        // headers (API keys) stay with the first one.
        if ((init?.method ?? "GET").toUpperCase() !== "GET" || hop >= 4) throw new Error(`${url.hostname} answered with a redirect`);
        const next = new URL(location, url);
        if (next.origin !== url.origin) init = { ...init, headers: undefined };
        url = next;
      }
    },
    records: {
      async model(name) {
        read();
        return structuredClone(getModel(name));
      },
      async query(model, payload) {
        read();
        const { data, meta } = await query(SYSTEM_CTX, model, payload);
        return { data, meta };
      },
      async get(model, id, options) {
        read();
        return findOne(SYSTEM_CTX, model, id, { locale: options?.locale });
      },
      async translations(model, id, options) {
        read();
        const def = getModel(model);
        const live = await readTranslations(def, id);
        return options?.pending ? mergeTranslations(live, (await rawRecord(def, id))?._draft?.__translations) : live;
      },
      async create(model, data) {
        write();
        return (await createRecord(SYSTEM_CTX, model, data)) as Data;
      },
      async update(model, id, data) {
        write();
        return (await updateRecord(SYSTEM_CTX, model, id, data)) as Data;
      },
      async delete(model, id) {
        write();
        await deleteRecord(SYSTEM_CTX, model, id);
      },
      async publish(model, id) {
        write();
        return await publishRecord(SYSTEM_CTX, model, id) as Data;
      },
      async notes(model, id) {
        const row = await getOne<{ data: string }>(`SELECT data FROM _sr_app_notes WHERE app_id = ? AND model = ? AND record_id = ?`, [appId, model, String(id)]);
        return row ? JSON.parse(row.data) : null;
      },
      async setNotes(model, id, notes) {
        const key = [appId, model, String(id)];
        if (notes === null || notes === undefined) return void (await run(`DELETE FROM _sr_app_notes WHERE app_id = ? AND model = ? AND record_id = ?`, key));
        const data = JSON.stringify(notes);
        if (data.length > MAX_NOTES) throw new AppStop(`Notes about a record can be ${MAX_NOTES / 1000} KB at most`);
        await run(`INSERT INTO _sr_app_notes (app_id, model, record_id, data, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(app_id, model, record_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`, [...key, data, now()]);
      },
    },
    email: {
      async send(message) {
        need(granted.email, "send email");
        await sendEmail(message);
      },
    },
    settings: {
      async save(values) {
        secrets.push(...await patchSettings(appId, values));
        Object.assign(settings, values);
      },
    },
    media: {
      async upload({ name, type, data, alt, folder }) {
        need(granted.media, "add media");
        return await uploadMedia(new File([data as BlobPart], name, { type }), alt, folder) as unknown as Promise<Data>;
      },
    },
  };
}
