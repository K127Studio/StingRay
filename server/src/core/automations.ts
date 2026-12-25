import { config } from "../config.js";
import { all, db, get, run, now } from "./db.js";
import { isStopping, track } from "./lifecycle.js";
import { sendEmail } from "./email/send.js";
import { bus, type ChangeEvent } from "./events.js";
import { createRecord, publishRecord, updateRecord } from "./mutations.js";
import { hasModel } from "./registry.js";
import { HttpError, SYSTEM_CTX } from "./types.js";

/**
 * Automations ("when X happens, do Y") configured from the admin, no code.
 *   trigger:    { type: "event", model, events: [create|update|delete|publish|unpublish] }
 *               { type: "schedule", everyMinutes }   { type: "manual" }
 *   conditions: a filter on the record, same operators as queries (_eq, _gt, _in, _contains, _null,
 *               _and/_or/_not), plus { _changed: ["field"] } for updates.
 *   actions:    run in order; a failing action stops the run. Text supports {{record.field}},
 *               {{previous.field}}, {{event}}, {{model}}, {{id}}, {{now}}.
 */

export type Trigger = { type: "event"; model: string; events: string[] } | { type: "schedule"; everyMinutes: number } | { type: "manual" };

export type Action =
  | { type: "email"; to: string; subject: string; body: string }
  | { type: "webhook"; url: string; method?: "POST" | "PUT" | "PATCH" | "GET"; body?: string; headers?: Record<string, string> }
  | { type: "update"; data: Record<string, unknown> }
  | { type: "create"; model: string; data: Record<string, unknown> }
  | { type: "publish" }
  | { type: "log"; message: string };

export interface Automation {
  id: number;
  name: string;
  enabled: boolean;
  trigger: Trigger;
  conditions: Record<string, unknown> | null;
  actions: Action[];
  last_run_at: string | null;
}

const EVENTS = ["create", "update", "delete", "publish", "unpublish"];
const MAX_DEPTH = 3;
const MAX_ACTIONS = 20;

export function bootstrapAutomationTables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _sr_automations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      trigger TEXT NOT NULL,
      conditions TEXT,
      actions TEXT NOT NULL,
      last_run_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS _sr_automation_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      automation_id INTEGER NOT NULL REFERENCES _sr_automations(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      trigger TEXT NOT NULL,
      log TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS _sr_automation_runs_by ON _sr_automation_runs(automation_id, id);
  `);
}

const decode = (r: any): Automation => ({
  ...r,
  enabled: !!r.enabled,
  trigger: JSON.parse(r.trigger),
  conditions: r.conditions ? JSON.parse(r.conditions) : null,
  actions: JSON.parse(r.actions),
});

export function listAutomations(): Automation[] {
  return all(`SELECT * FROM _sr_automations ORDER BY id`).map(decode);
}

export function getAutomation(id: number) {
  const row = get(`SELECT * FROM _sr_automations WHERE id = ?`, [id]);
  if (!row) throw new HttpError(404, "Automation not found");
  return decode(row);
}

function validate(input: any) {
  const name = String(input?.name ?? "").trim();
  if (!name) throw new HttpError(400, "Name is required");
  const t = input.trigger ?? {};
  let trigger: Trigger;
  if (t.type === "event") {
    if (t.model !== "*" && !hasModel(t.model)) throw new HttpError(400, `Unknown model: ${t.model}`);
    const events = (Array.isArray(t.events) ? t.events : []).filter((e: string) => EVENTS.includes(e));
    if (!events.length) throw new HttpError(400, "Pick at least one event");
    trigger = { type: "event", model: t.model, events };
  } else if (t.type === "schedule") {
    const every = Math.round(Number(t.everyMinutes));
    if (!(every >= 1 && every <= 60 * 24 * 31)) throw new HttpError(400, "Schedule: every 1 minute to 31 days");
    trigger = { type: "schedule", everyMinutes: every };
  } else if (t.type === "manual") trigger = { type: "manual" };
  else throw new HttpError(400, "Trigger type must be event, schedule or manual");

  const actions: Action[] = Array.isArray(input.actions) ? input.actions : [];
  if (!actions.length) throw new HttpError(400, "Add at least one action");
  if (actions.length > MAX_ACTIONS) throw new HttpError(400, `At most ${MAX_ACTIONS} actions`);
  for (const [i, a] of actions.entries()) {
    const at = `Action ${i + 1}`;
    if (a.type === "email") {
      if (!a.to || !a.subject) throw new HttpError(400, `${at}: email needs to and subject`);
    } else if (a.type === "webhook") {
      if (!/^https?:\/\//.test(a.url ?? "")) throw new HttpError(400, `${at}: webhook URL must start with http(s)://`);
    } else if (a.type === "update" || a.type === "publish") {
      if (trigger.type !== "event") throw new HttpError(400, `${at}: "${a.type}" acts on the record of an event trigger`);
      if (a.type === "update" && (!a.data || typeof a.data !== "object")) throw new HttpError(400, `${at}: update needs data`);
    } else if (a.type === "create") {
      if (!hasModel(a.model)) throw new HttpError(400, `${at}: unknown model ${a.model}`);
    } else if (a.type !== "log") throw new HttpError(400, `${at}: unknown action type`);
  }
  const conditions = input.conditions && typeof input.conditions === "object" && Object.keys(input.conditions).length ? input.conditions : null;
  return { name, enabled: input.enabled !== false, trigger, conditions, actions };
}

export function saveAutomation(id: number | null, input: unknown) {
  const a = validate(input);
  if (id === null) {
    const res = run(`INSERT INTO _sr_automations (name, enabled, trigger, conditions, actions, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
      a.name,
      a.enabled ? 1 : 0,
      a.trigger,
      a.conditions,
      a.actions,
      now(),
      now(),
    ]);
    return getAutomation(Number(res.lastInsertRowid));
  }
  getAutomation(id);
  run(`UPDATE _sr_automations SET name = ?, enabled = ?, trigger = ?, conditions = ?, actions = ?, updated_at = ? WHERE id = ?`, [a.name, a.enabled ? 1 : 0, a.trigger, a.conditions, a.actions, now(), id]);
  return getAutomation(id);
}

export function deleteAutomation(id: number) {
  run(`DELETE FROM _sr_automations WHERE id = ?`, [id]);
}

export function listRuns(id: number) {
  return all(`SELECT * FROM _sr_automation_runs WHERE automation_id = ? ORDER BY id DESC LIMIT 50`, [id]).map((r) => ({ ...r, log: JSON.parse(r.log), trigger: JSON.parse(r.trigger) }));
}

/* ----------------------------------------------------------------- conditions */

function cmp(v: any, ops: Record<string, any>): boolean {
  for (const [op, x] of Object.entries(ops)) {
    const ok = (() => {
      switch (op) {
        case "_eq":
          return x === null ? v === null || v === undefined : v == x;
        case "_neq":
          return x === null ? v !== null && v !== undefined : v != x;
        case "_gt":
          return v > x;
        case "_gte":
          return v >= x;
        case "_lt":
          return v < x;
        case "_lte":
          return v <= x;
        case "_in":
          return Array.isArray(x) && x.some((y) => y == v);
        case "_nin":
          return Array.isArray(x) && !x.some((y) => y == v);
        case "_contains":
          return Array.isArray(v) ? v.includes(x) : String(v ?? "").toLowerCase().includes(String(x).toLowerCase());
        case "_startsWith":
          return String(v ?? "").startsWith(String(x));
        case "_endsWith":
          return String(v ?? "").endsWith(String(x));
        case "_null":
          return x ? v === null || v === undefined : v !== null && v !== undefined;
        default:
          throw new HttpError(400, `Unknown operator in conditions: ${op}`);
      }
    })();
    if (!ok) return false;
  }
  return true;
}

/** In-memory version of the query filter, on the event's record (and previous record for _changed). */
export function matchRecord(where: any, record: Record<string, any> | null, previous?: Record<string, any> | null): boolean {
  if (!where || typeof where !== "object") return true;
  const rec = record ?? previous ?? {};
  for (const [key, value] of Object.entries(where)) {
    if (key === "_and") {
      if (!(value as any[]).every((w) => matchRecord(w, record, previous))) return false;
    } else if (key === "_or") {
      if (!(value as any[]).some((w) => matchRecord(w, record, previous))) return false;
    } else if (key === "_not") {
      if (matchRecord(value, record, previous)) return false;
    } else if (key === "_changed") {
      const fields = Array.isArray(value) ? value : [value];
      if (!previous || !record || !fields.some((f) => JSON.stringify(record[f] ?? null) !== JSON.stringify(previous[f] ?? null))) return false;
    } else {
      const ops = value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((k) => k.startsWith("_")) ? value : { _eq: value };
      if (!cmp(rec[key], ops as Record<string, any>)) return false;
    }
  }
  return true;
}

/* ----------------------------------------------------------------- templates */

interface Scope {
  record: Record<string, any> | null;
  previous: Record<string, any> | null;
  event: string;
  model: string;
  id: string | number | null;
  now: string;
}

function lookup(path: string, scope: Scope): unknown {
  return path.split(".").reduce<any>((v, k) => (v === null || v === undefined ? undefined : v[k]), scope);
}

/** "{{record.title}} by {{record.author_id}}" → text. A value that is exactly one {{…}} keeps its type. */
function render(value: unknown, scope: Scope): unknown {
  if (typeof value === "string") {
    const whole = value.match(/^\{\{\s*([\w.]+)\s*\}\}$/);
    if (whole) return lookup(whole[1], scope) ?? null;
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, p: string) => {
      const v = lookup(p, scope);
      return v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => render(v, scope));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, scope)]));
  return value;
}

/* ----------------------------------------------------------------- running */

// Automations running right now: their own writes don't trigger them again (no loops).
const active = new Set<number>();
let depth = 0;

async function runAction(a: Action, scope: Scope, model: string | null) {
  switch (a.type) {
    case "email": {
      const to = String(render(a.to, scope));
      await sendEmail({ to, subject: String(render(a.subject, scope)), body: String(render(a.body ?? "", scope)) });
      return `Email sent to ${to}`;
    }
    case "webhook": {
      const method = a.method ?? "POST";
      const body = method === "GET" ? undefined : a.body ? String(render(a.body, scope)) : JSON.stringify({ event: scope.event, model: scope.model, id: scope.id, record: scope.record, previous: scope.previous, at: scope.now });
      const res = await fetch(String(render(a.url, scope)), {
        method,
        headers: { "content-type": "application/json", "user-agent": "Stingray-Automations/1.0", ...(a.headers ?? {}) },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`Webhook answered HTTP ${res.status}`);
      return `Webhook ${method} → HTTP ${res.status}`;
    }
    case "update": {
      if (!model || scope.id === null) throw new Error("No record to update");
      await updateRecord(SYSTEM_CTX, model, scope.id, render(a.data, scope) as Record<string, unknown>);
      return `Updated ${model} #${scope.id}`;
    }
    case "create": {
      const rec = await createRecord(SYSTEM_CTX, a.model, render(a.data ?? {}, scope) as Record<string, unknown>);
      return `Created ${a.model} #${(rec as any)?.id ?? ""}`;
    }
    case "publish": {
      if (!model || scope.id === null) throw new Error("No record to publish");
      publishRecord(SYSTEM_CTX, model, scope.id);
      return `Published ${model} #${scope.id}`;
    }
    case "log":
      return String(render(a.message, scope));
  }
}

/** Runs an automation now; a stopping server waits for it to finish. */
export const runAutomation = (automation: Automation, change: Partial<ChangeEvent> | null, why: string) => track(execute(automation, change, why));

async function execute(automation: Automation, change: Partial<ChangeEvent> | null, why: string) {
  const started = performance.now();
  const scope: Scope = {
    record: change?.record ?? null,
    previous: change?.previous ?? null,
    event: change?.event ?? why,
    model: change?.model ?? "",
    id: change?.id ?? null,
    now: now(),
  };
  const log: { action: string; ok: boolean; message: string }[] = [];
  let status = "success";
  active.add(automation.id);
  depth++;
  try {
    for (const a of automation.actions) {
      try {
        log.push({ action: a.type, ok: true, message: await runAction(a, scope, change?.model ?? null) });
      } catch (error) {
        log.push({ action: a.type, ok: false, message: (error as Error).message });
        status = "failed";
        break;
      }
    }
  } finally {
    active.delete(automation.id);
    depth--;
  }
  run(`INSERT INTO _sr_automation_runs (automation_id, status, trigger, log, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [
    automation.id,
    status,
    { why, model: scope.model, event: scope.event, id: scope.id },
    log,
    Math.round(performance.now() - started),
    now(),
  ]);
  run(`UPDATE _sr_automations SET last_run_at = ? WHERE id = ?`, [now(), automation.id]);
  run(`DELETE FROM _sr_automation_runs WHERE automation_id = ? AND id NOT IN (SELECT id FROM _sr_automation_runs WHERE automation_id = ? ORDER BY id DESC LIMIT 200)`, [automation.id, automation.id]);
  return { status, log };
}

function onChange(change: ChangeEvent) {
  if (depth >= MAX_DEPTH) return;
  const matches = listAutomations().filter(
    (a) => a.enabled && !active.has(a.id) && a.trigger.type === "event" && (a.trigger.model === change.model || a.trigger.model === "*") && a.trigger.events.includes(change.event),
  );
  for (const a of matches) {
    let ok = false;
    try {
      ok = matchRecord(a.conditions, change.record, change.previous);
    } catch (error) {
      console.warn(`[stingray] automation "${a.name}" conditions:`, (error as Error).message);
    }
    if (!ok) continue;
    // Mark it active now, so writes it causes before it starts don't queue it twice.
    runAutomation(a, change, "event").catch((error) => console.error(`[stingray] automation "${a.name}":`, error));
  }
}

async function onTick() {
  for (const a of listAutomations()) {
    if (isStopping()) return;
    if (!a.enabled || a.trigger.type !== "schedule" || active.has(a.id)) continue;
    const last = a.last_run_at ? new Date(a.last_run_at).getTime() : 0;
    if (Date.now() - last < a.trigger.everyMinutes * 60_000) continue;
    await runAutomation(a, null, "schedule").catch((error) => console.error(`[stingray] automation "${a.name}":`, error));
  }
}

export function startAutomations() {
  bus.on("change", onChange);
  setInterval(() => onTick().catch((e) => console.error("[stingray] automations:", e)), config.schedulerIntervalMs).unref();
}
