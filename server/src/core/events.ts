import { EventEmitter } from "node:events";
import { createHmac, randomBytes } from "node:crypto";
import { changedFields, matchRecord } from "./conditions.js";
import { wantsEvent } from "./eventmatch.js";
import { getAll, getOne, run, now, insert } from "../lib/db/index.js";
import { isResting, track } from "./lifecycle.js";

export type DataEvent = "create" | "update" | "delete" | "publish" | "unpublish";

/** Who made a change: a person, an API key, an app, or Stingray itself (and extensions, with SYSTEM_CTX). */
export interface ChangeAuthor {
  kind: "user" | "apiKey" | "public" | "system" | "app";
  id: number | null;
  /** The name of the API key, the id of the app. */
  name: string | null;
}

export interface ChangeEvent {
  model: string;
  event: DataEvent;
  id: string | number;
  record: Record<string, any> | null;
  previous?: Record<string, any> | null;
  at: string;
  by?: ChangeAuthor;
}

/** In-process bus: realtime subscriptions listen here, and nobody waits for them. */
export const bus = new EventEmitter();
bus.setMaxListeners(1000);

const followers: ((change: ChangeEvent) => Promise<void>)[] = [];
/** Work to write down for every change (automations, apps): the request that made it is answered only once that is stored. */
export const onChange = (follower: (change: ChangeEvent) => Promise<void>) => void followers.push(follower);

export async function publish(change: ChangeEvent) {
  bus.emit("change", change);
  for (const follow of followers) {
    try {
      await follow(change);
    } catch (error) {
      // The record is saved already: this must not fail the request.
      console.error("[stingray] after a change:", error);
    }
  }
  await enqueueWebhooks(change);
}

/* ----------------------------------------------------------------- webhooks */

export interface WebhookRow {
  id: number;
  name: string;
  url: string;
  model: string;
  events: string;
  secret: string;
  enabled: number;
  conditions: string | null;
  /** "record": the record goes with the message. "reference": only which one it is. */
  content: "record" | "reference";
}

export const newWebhookSecret = () => `whsec_${randomBytes(24).toString("base64url")}`;

async function enqueueWebhooks(change: ChangeEvent) {
  const hooks = await getAll<WebhookRow>(`SELECT * FROM _sr_webhooks WHERE enabled = 1 AND (model = ? OR model = '*')`, [change.model]);
  for (const hook of hooks) {
    const events: string[] = JSON.parse(hook.events);
    if (!wantsEvent(events, change.event)) continue;
    if (hook.conditions && !matchRecord(JSON.parse(hook.conditions), change.record, change.previous)) continue;
    const payload = {
      event: `${change.model}.${change.event}`,
      model: change.model,
      id: change.id,
      ...(hook.content !== "reference" && { data: change.record, previous: change.previous ?? null }),
      changed: changedFields(change.record, change.previous),
      by: change.by ?? null,
      timestamp: change.at,
    };
    await run(
      `INSERT INTO _sr_webhook_deliveries (webhook_id, event, model, payload, status, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
      [hook.id, change.event, change.model, payload, now(), now(), now()],
    );
  }
  if (hooks.length) wake();
}

export const sign = (secret: string, timestamp: string, body: string) => createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

/** A site can be down for a weekend: tried again after 10 s, 20 s, 40 s… then every hour, for three days. */
const GIVE_UP_AFTER_MS = 3 * 24 * 3600_000;
const MAX_WAIT_MS = 3600_000;
/** Finished deliveries kept in the log. */
const KEEP_DELIVERIES = 5000;
const inFlight = new Set<number>();
let running = false;

async function deliver(delivery: any) {
  const hook = await getOne<WebhookRow>(`SELECT * FROM _sr_webhooks WHERE id = ?`, [delivery.webhook_id]);
  if (!hook) return;
  const body = delivery.payload as string;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const started = performance.now();
  const attempts = delivery.attempts + 1;
  try {
    const res = await fetch(hook.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Stingray-Webhooks/1.0",
        "x-stingray-event": `${delivery.model}.${delivery.event}`,
        "x-stingray-delivery": String(delivery.id),
        "x-stingray-timestamp": timestamp,
        "x-stingray-signature": `sha256=${sign(hook.secret, timestamp, body)}`,
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    const text = (await res.text()).slice(0, 4000);
    const duration = Math.round(performance.now() - started);
    if (res.ok) {
      await run(`UPDATE _sr_webhook_deliveries SET status = 'success', attempts = ?, response_status = ?, response_body = ?, duration_ms = ?, error = NULL, updated_at = ? WHERE id = ?`, [attempts, res.status, text, duration, now(), delivery.id]);
    } else {
      await fail(delivery, attempts, `HTTP ${res.status}`, res.status, text, duration);
    }
  } catch (error) {
    await fail(delivery, attempts, (error as Error).message, null, null, Math.round(performance.now() - started));
  }
}

async function fail(delivery: any, attempts: number, error: string, status: number | null, body: string | null, duration: number) {
  const giveUp = Date.now() - Date.parse(delivery.created_at) > GIVE_UP_AFTER_MS;
  const next = new Date(Date.now() + Math.min(10_000 * 2 ** (attempts - 1), MAX_WAIT_MS)).toISOString();
  await run(
    `UPDATE _sr_webhook_deliveries SET status = ?, attempts = ?, next_attempt_at = ?, response_status = ?, response_body = ?, duration_ms = ?, error = ?, updated_at = ? WHERE id = ?`,
    [giveUp ? "failed" : "retrying", attempts, next, status, body, duration, error, now(), delivery.id],
  );
}

const wake = () => void setImmediate(() => processQueue().catch((error) => console.error("[stingray] webhook worker:", error)));

export async function processQueue() {
  // Stopping: queued deliveries stay in the database and go out after the restart.
  if (running || isResting()) return;
  running = true;
  try {
    const due = await getAll(`SELECT * FROM _sr_webhook_deliveries WHERE status IN ('pending', 'retrying') AND next_attempt_at <= ? ORDER BY id LIMIT 20`, [now()]);
    await Promise.all(
      due
        .filter((d) => !inFlight.has(d.id))
        .map(async (d) => {
          inFlight.add(d.id);
          try {
            await track(deliver(d));
          } finally {
            inFlight.delete(d.id);
          }
        }),
    );
  } finally {
    running = false;
  }
}

export async function redeliver(id: number) {
  const d = await getOne(`SELECT * FROM _sr_webhook_deliveries WHERE id = ?`, [id]);
  if (!d) return null;
  const newId = await insert(
    `INSERT INTO _sr_webhook_deliveries (webhook_id, event, model, payload, status, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
    [d.webhook_id, d.event, d.model, d.payload, now(), now(), now()],
  );
  wake();
  return newId;
}

export async function sendTestEvent(webhookId: number) {
  const hook = await getOne<WebhookRow>(`SELECT * FROM _sr_webhooks WHERE id = ?`, [webhookId]);
  if (!hook) return null;
  const payload = { event: `${hook.model}.test`, model: hook.model, id: null, data: { ping: true }, timestamp: now() };
  const newId = await insert(
    `INSERT INTO _sr_webhook_deliveries (webhook_id, event, model, payload, status, next_attempt_at, created_at, updated_at) VALUES (?, 'test', ?, ?, 'pending', ?, ?, ?)`,
    [hook.id, hook.model, payload, now(), now(), now()],
  );
  wake();
  return newId;
}

async function pruneDeliveries() {
  await run(`DELETE FROM _sr_webhook_deliveries WHERE status IN ('success', 'failed') AND id <= (SELECT id FROM _sr_webhook_deliveries ORDER BY id DESC LIMIT 1 OFFSET ?)`, [KEEP_DELIVERIES]);
}

export function startWebhookWorker() {
  setInterval(() => pruneDeliveries().catch((error) => console.error("[stingray] webhook worker:", error)), 3600_000).unref();
  setInterval(wake, 2000).unref();
}
