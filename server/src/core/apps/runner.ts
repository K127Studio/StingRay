import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "../../config.js";
import { changedFields, matchRecord } from "../conditions.js";
import { getAll, getOne, now, run, insert } from "../../lib/db/index.js";
import { onChange, type ChangeEvent } from "../events.js";
import { registerHooks, type HookEvent } from "../hooks.js";
import { isResting, track } from "../lifecycle.js";
import { mergeTranslations } from "../mutations.js";
import { rawRecord } from "../query.js";
import { getModel, hasModel, onSchemaChange } from "../registry.js";
import { appStore, currentRequest, replyStore, requestStore, type RequestInfo } from "../requestinfo.js";
import { HttpError, type ModelDef } from "../types.js";
import { perform } from "./actions.js";
import { findApp, loadModule } from "./catalog.js";
import type { AppEvent } from "./manifest.js";
import { AppRejection, AppStop, createServices, type AppContext } from "./services.js";
import { bootstrapAppTables, cleanOptions, connectionsFor, getConnection, getInstalled, listConnections, resolveSettings, type AppConnection } from "./store.js";

/**
 * Runs apps on data events.
 *   before*  inside the request: may change the data or refuse the operation. No retries.
 *   after*   from a queue in the database: survives a restart, retried with growing waits, one
 *            at a time per record so results land in order. A run can happen twice (a crash after
 *            the work but before it was recorded), so apps should be safe to repeat.
 */

const AFTER: Record<ChangeEvent["event"], AppEvent> = { create: "afterCreate", update: "afterUpdate", delete: "afterDelete", publish: "afterPublish", unpublish: "afterUnpublish" };
const MAX_ATTEMPTS = 5;
const MAX_PARALLEL = 4;
const MAX_CHAIN = 5;
const BEFORE_TIMEOUT_MS = 30_000;
const KEEP_RUNS = 500;
/** 15 s, 1 min, 4 min, 16 min (shorter when tests lower the scheduler interval). */
const retryDelay = (attempt: number) => Math.min(15_000, config.schedulerIntervalMs) * 4 ** (attempt - 1);

/** Connections whose work caused the current one: an app is never triggered by its own writes. */
const chainStore = new AsyncLocalStorage<number[]>();

type Data = Record<string, any>;
interface Payload {
  record: Data | null;
  previous: Data | null;
  at: string;
  request: RequestInfo | null;
}

interface Work extends Payload {
  connection: AppConnection;
  event: AppContext["event"];
  id: string | number | null;
  data: Data | null;
  input?: unknown;
  attempt: number;
  chain: number[];
  log: string[];
}

/** A copy without the password fields: before a save they hold what the person typed, which no app may see or send on. */
function withoutPasswords(model: ModelDef, row: Data | null) {
  const copy = structuredClone(row);
  for (const { name } of model.fields.filter((f) => f.type === "password")) {
    for (const part of [copy, ...Object.values(copy?._translations ?? {})]) if (part && typeof part === "object") delete (part as Data)[name];
  }
  return copy;
}

/** What an app writes counts as done by the request that triggered it, not by whichever one woke the queue. */
const inOrigin = <T>(work: Work, fn: () => Promise<T>) => requestStore.run(work.request, () => chainStore.run([...work.chain, work.connection.id], () => appStore.run(work.connection.app_id, fn)));

/** Loads the app, runs it and does what it returned, all within a time limit. Secrets are removed from the log and from errors. */
async function execute(work: Work): Promise<Data[]> {
  const { connection: c, log } = work;
  const entry = await findApp(c.app_id);
  const { manifest } = entry;
  const installed = await getInstalled(c.app_id);
  const model = getModel(c.model);
  const { values, missing, secrets } = resolveSettings(manifest, installed.settings);
  const redact = (s: string) => secrets.reduce((text, secret) => text.replaceAll(secret, "•••"), s);
  if (missing.length) throw new AppStop(`Not set up yet: ${missing.join(", ")}`);
  const app = await loadModule(entry);

  const timeout = work.event.startsWith("before") ? Math.min(manifest.timeoutMs, BEFORE_TIMEOUT_MS) : manifest.timeoutMs;
  const abort = new AbortController();
  const [record, previous, data] = [work.record, work.previous, work.data].map((row) => withoutPasswords(model, row));
  const ctx: AppContext = {
    app: { id: manifest.id, version: manifest.version },
    event: work.event,
    model: structuredClone(model),
    id: work.id,
    record,
    previous,
    data,
    changed: data ? changedFields(data, record) : changedFields(record, previous),
    settings: values,
    options: cleanOptions(manifest, model, c.options, c.events, false),
    input: work.input ?? null,
    at: work.at,
    request: installed.granted.request ? structuredClone(work.request) : null,
    attempt: work.attempt,
    signal: abort.signal,
    services: createServices(c.app_id, installed.granted, abort.signal, values, secrets),
    log: (message) => void (log.length < 100 && log.push(redact(String(message)).slice(0, 500))),
    reject: (message) => {
      throw new AppRejection(message);
    },
  };
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => {
      const error = new Error(`Took longer than ${timeout / 1000} s`);
      no(error);
      abort.abort(error);
    }, timeout);
  });
  try {
    return await Promise.race([inOrigin(work, async () => perform(await app.run(ctx), ctx)), late]);
  } catch (error) {
    const message = redact((error as Error)?.message ?? String(error)).slice(0, 1000);
    if (error instanceof AppRejection) throw new AppRejection(message);
    // HttpError: Stingray itself refused what the app wrote, and would again.
    throw error instanceof AppStop || error instanceof HttpError || (error as any)?.retry === false ? new AppStop(message) : new Error(message);
  } finally {
    clearTimeout(timer!);
  }
}

/** The line in Runs of an app that ran at once, without the queue. */
async function remember(c: AppConnection, event: AppContext["event"], id: string | number | undefined, started: number, log: string[], error: Error | null) {
  try {
    await run(
      `INSERT INTO _sr_app_runs (app_id, connection_id, model, record_id, event, status, attempts, log, error, duration_ms, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      [c.app_id, c.id, c.model, id === undefined ? null : String(id), event, error ? "failed" : "success", log, error?.message ?? null, Math.round(performance.now() - started), now(), now()],
    );
    await prune(c.app_id);
  } catch {
    /* the app was removed while it ran */
  }
}

/* ----------------------------------------------------------------- before* */

async function runBefore(event: AppEvent, e: HookEvent) {
  const chain = chainStore.getStore() ?? [];
  if (chain.length >= MAX_CHAIN) return;
  let data = e.data;
  let changed = false;
  for (const c of await connectionsFor(e.model.name, event)) {
    if (chain.includes(c.id)) continue;
    const record = e.previous ?? null;
    if (c.conditions && !matchRecord(c.conditions, event === "beforeDelete" ? record : { ...record, ...data }, event === "beforeDelete" ? null : record)) continue;
    const log: string[] = [];
    const started = performance.now();
    let error: Error | null = null;
    try {
      // beforeDelete has no incoming data.
      const changes = await execute({ connection: c, event, id: e.id ?? null, record, previous: null, at: now(), request: currentRequest(), data: event === "beforeDelete" ? null : (data ?? {}), attempt: 1, chain, log });
      for (const { _translations, ...rest } of changes) {
        data = { ...data, ...rest };
        if (_translations) data._translations = mergeTranslations(data._translations, _translations);
        changed = true;
      }
    } catch (err) {
      error = err as Error;
    }
    await remember(c, event, e.id, started, log, error);
    // ctx.reject() always refuses the operation; other failures only when the connection says so.
    if (error && (c.on_error === "block" || error instanceof AppRejection)) throw new HttpError(422, error.message);
  }
  return changed ? data : undefined;
}

/* ----------------------------------------------------------------- after*: queue */

async function enqueue(c: AppConnection, event: AppContext["event"], id: string | number, change: Omit<Payload, "request">, chain: number[]) {
  // Addresses and devices are personal data: kept in the queue only for apps allowed to see them.
  const payload: Payload = { ...change, request: (await getInstalled(c.app_id)).granted.request ? currentRequest() : null };
  const newId = await insert(
    `INSERT INTO _sr_app_runs (app_id, connection_id, model, record_id, event, status, next_attempt_at, payload, chain, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
    [c.app_id, c.id, c.model, String(id), event, now(), payload, chain, now(), now()],
  );
  wake();
  return newId;
}

async function follow(change: ChangeEvent) {
  const chain = chainStore.getStore() ?? [];
  if (chain.length >= MAX_CHAIN) return;
  for (const c of await connectionsFor(change.model, AFTER[change.event])) {
    if (!chain.includes(c.id) && (!c.conditions || matchRecord(c.conditions, change.record, change.previous))) await enqueue(c, AFTER[change.event], change.id, { record: change.record, previous: change.previous ?? null, at: change.at }, chain);
  }
}

const running = new Set<number>();
const wake = () => void setImmediate(() => processRuns().catch((error) => console.error("[stingray] apps:", error)));

async function runOne(row: any) {
  const attempt = row.attempts + 1;
  const log: string[] = [];
  const started = performance.now();
  const finish = (status: string, error: string | null, next: string | null = null) =>
    run(`UPDATE _sr_app_runs SET status = ?, error = ?, next_attempt_at = ?, log = ?, duration_ms = ?, payload = CASE WHEN ? = 'success' THEN NULL ELSE payload END, updated_at = ? WHERE id = ?`, [
      status,
      error,
      next,
      log,
      Math.round(performance.now() - started),
      status,
      now(),
      row.id,
    ]);
  // Read a moment ago: only who changes it from "waiting" runs it.
  const { changes } = await run(`UPDATE _sr_app_runs SET status = 'running', attempts = ?, updated_at = ? WHERE id = ? AND attempts = ? AND status IN ('pending', 'retrying')`, [attempt, now(), row.id, row.attempts]);
  if (!changes) return;
  try {
    const connection = await getConnection(row.connection_id);
    if (row.event !== "manual" && (!connection.enabled || !(await getInstalled(row.app_id)).enabled)) return void (await finish("skipped", "Turned off before it could run"));
    const { record, previous, at = row.created_at, request = null } = JSON.parse(row.payload) as Payload;
    const id = getModel(row.model).primaryKeyType === "TEXT" ? row.record_id : Number(row.record_id);
    await execute({ connection, event: row.event, id, record, previous, at, request, data: null, attempt, chain: JSON.parse(row.chain), log });
    await finish("success", null);
  } catch (error) {
    const giveUp = error instanceof AppRejection || error instanceof AppStop || error instanceof HttpError || attempt >= MAX_ATTEMPTS;
    await finish(giveUp ? "failed" : "retrying", (error as Error).message, giveUp ? null : new Date(Date.now() + retryDelay(attempt)).toISOString());
  }
  await prune(row.app_id);
}

export async function processRuns() {
  // Stopping: queued runs stay in the database and go on after the restart.
  if (isResting() || running.size >= MAX_PARALLEL) return;
  const due = await getAll(
    `SELECT * FROM _sr_app_runs r WHERE status IN ('pending', 'retrying') AND next_attempt_at <= ?
       AND NOT EXISTS (SELECT 1 FROM _sr_app_runs p WHERE p.connection_id = r.connection_id AND p.record_id = r.record_id AND p.id < r.id AND p.status IN ('pending', 'retrying', 'running'))
     ORDER BY id LIMIT ?`,
    [now(), MAX_PARALLEL - running.size],
  );
  for (const row of due) {
    if (running.has(row.id) || running.size >= MAX_PARALLEL) continue;
    running.add(row.id);
    // Outside any app's context: the chain of a run is the one stored with it.
    chainStore.run([], () =>
      track(runOne(row))
        .catch((error) => console.error("[stingray] apps:", error))
        .finally(() => {
          running.delete(row.id);
          wake();
        }),
    );
  }
}

async function prune(appId: string) {
  await run(`DELETE FROM _sr_app_runs WHERE app_id = ? AND status IN ('success', 'failed', 'skipped') AND id <= (SELECT id FROM _sr_app_runs WHERE app_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`, [appId, appId, KEEP_RUNS]);
}

/* ----------------------------------------------------------------- admin operations */

export async function runOnRecord(appId: string, connectionId: number, recordId: unknown) {
  const c = await getConnection(connectionId);
  if (c.app_id !== appId) throw new HttpError(404, "Connection not found");
  if (!hasModel(c.model)) throw new HttpError(400, "This model no longer exists");
  const model = getModel(c.model);
  const record = recordId === undefined || recordId === "" ? null : await rawRecord(model, recordId as string);
  if (!record) throw new HttpError(404, `${c.model} ${recordId ?? ""} not found`);
  return { runId: await enqueue(c, "manual", record[model.primaryKey], { record, previous: null, at: now() }, []) };
}

/**
 * For extensions: runs an app on a record now and gives back what it answers with { type: "respond" }.
 * The app has to be connected to the model, with or without events; conditions do not count, `input` reaches
 * it as ctx.input. No further tries: the caller hears what went wrong.
 */
export async function runApp(appId: string, { model: name, id, input }: { model: string; id: string | number; input?: unknown }): Promise<Data> {
  if (!(await getInstalled(appId)).enabled) throw new HttpError(409, `${appId} is switched off`);
  const connection = (await listConnections(appId)).find((c) => c.model === name && c.enabled);
  if (!connection) throw new HttpError(409, `${appId} is not connected to ${name}`);
  const model = getModel(name);
  const record = await rawRecord(model, id);
  if (!record) throw new HttpError(404, `${name} ${id} not found`);
  const log: string[] = [];
  const started = performance.now();
  const reply: Record<string, Data> = {};
  let failure: Error | null = null;
  try {
    await track(replyStore.run(reply, () => execute({ connection, event: "manual", id, record, previous: null, data: null, input, at: now(), request: currentRequest(), attempt: 1, chain: chainStore.getStore() ?? [], log })));
  } catch (error) {
    failure = error as Error;
  }
  await remember(connection, "manual", id, started, log, failure);
  if (failure) throw failure instanceof HttpError ? failure : new HttpError(failure instanceof AppRejection ? 422 : 502, failure.message);
  return reply[appId] ?? {};
}

export async function retryRun(appId: string, id: number) {
  const row = await getOne(`SELECT * FROM _sr_app_runs WHERE id = ? AND app_id = ?`, [id, appId]);
  if (!row) throw new HttpError(404, "Run not found");
  if (row.status !== "failed" || !row.payload) throw new HttpError(409, "Only failed after-save runs can be retried");
  await run(`UPDATE _sr_app_runs SET status = 'pending', attempts = 0, error = NULL, next_attempt_at = ?, updated_at = ? WHERE id = ?`, [now(), now(), id]);
  wake();
}

export async function listAppRuns(appId: string) {
  return (await getAll(`SELECT id, connection_id, model, record_id, event, status, attempts, next_attempt_at, log, error, duration_ms, created_at, payload IS NOT NULL AS retryable FROM _sr_app_runs WHERE app_id = ? ORDER BY id DESC LIMIT 100`, [appId])).map((r) => ({
    ...r,
    log: JSON.parse(r.log),
    retryable: !!r.retryable && r.status === "failed",
  }));
}

export async function testApp(id: string) {
  const entry = await findApp(id);
  const installed = await getInstalled(id);
  const { values, missing, secrets } = resolveSettings(entry.manifest, installed.settings);
  if (missing.length) throw new HttpError(400, `Not set up yet: ${missing.join(", ")}`);
  const app = await loadModule(entry);
  if (!app.test) return { message: "Settings are complete" };
  const signal = AbortSignal.timeout(BEFORE_TIMEOUT_MS);
  try {
    return { message: String((await app.test({ settings: values, signal, services: createServices(id, installed.granted, signal, values, secrets) })) ?? "It works") };
  } catch (error) {
    throw new HttpError(
      502,
      secrets.reduce((text, s) => text.replaceAll(s, "•••"), (error as Error).message),
    );
  }
}

export async function startApps() {
  // Runs cut off by a crash or a forced stop start again.
  await run(`UPDATE _sr_app_runs SET status = 'pending', next_attempt_at = ? WHERE status = 'running'`, [now()]);
  registerHooks(
    {
      model: "*",
      beforeCreate: async (e) => await runBefore("beforeCreate", e) as any,
      beforeUpdate: async (e) => await runBefore("beforeUpdate", e) as any,
      beforeDelete: async (e) => void (await runBefore("beforeDelete", e)),
    },
    "apps",
  );
  onChange(follow);
  // Restoring a backup made before apps existed drops these tables, and every save looks them up.
  onSchemaChange(bootstrapAppTables);
  setInterval(wake, Math.min(2000, config.schedulerIntervalMs)).unref();
}
