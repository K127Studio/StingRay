import { EventEmitter } from "node:events";
import { createHmac, randomBytes } from "node:crypto";
import { wantsEvent } from "./eventmatch.js";
import { all, get, run, now } from "./db.js";
import { isStopping, track } from "./lifecycle.js";

export type DataEvent = "create" | "update" | "delete" | "publish" | "unpublish";

export interface ChangeEvent {
  model: string;
  event: DataEvent;
  id: string | number;
  record: Record<string, any> | null;
  previous?: Record<string, any> | null;
  at: string;
}

/** In-process bus: realtime subscriptions listen here. */
export const bus = new EventEmitter();
bus.setMaxListeners(1000);

export function publish(change: ChangeEvent) {
  bus.emit("change", change);
  enqueueWebhooks(change);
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
}

export const newWebhookSecret = () => `whsec_${randomBytes(24).toString("base64url")}`;

function enqueueWebhooks(change: ChangeEvent) {
  const hooks = all<WebhookRow>(`SELECT * FROM _sr_webhooks WHERE enabled = 1 AND (model = ? OR model = '*')`, [change.model]);
  for (const hook of hooks) {
    const events: string[] = JSON.parse(hook.events);
    if (!wantsEvent(events, change.event)) continue;
    const payload = { event: `${change.model}.${change.event}`, model: change.model, id: change.id, data: change.record, previous: change.previous ?? null, timestamp: change.at };
    run(
      `INSERT INTO _sr_webhook_deliveries (webhook_id, event, model, payload, status, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
      [hook.id, change.event, change.model, payload, now(), now(), now()],
    );
  }
  if (hooks.length) setImmediate(processQueue);
}

export const sign = (secret: string, timestamp: string, body: string) => createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

const MAX_ATTEMPTS = 6;
const inFlight = new Set<number>();
let running = false;

async function deliver(delivery: any) {
  const hook = get<WebhookRow>(`SELECT * FROM _sr_webhooks WHERE id = ?`, [delivery.webhook_id]);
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
      run(`UPDATE _sr_webhook_deliveries SET status = 'success', attempts = ?, response_status = ?, response_body = ?, duration_ms = ?, error = NULL, updated_at = ? WHERE id = ?`, [attempts, res.status, text, duration, now(), delivery.id]);
    } else {
      fail(delivery.id, attempts, `HTTP ${res.status}`, res.status, text, duration);
    }
  } catch (error) {
    fail(delivery.id, attempts, (error as Error).message, null, null, Math.round(performance.now() - started));
  }
}

function fail(id: number, attempts: number, error: string, status: number | null, body: string | null, duration: number) {
  const giveUp = attempts >= MAX_ATTEMPTS;
  // Exponential backoff: 10s, 20s, 40s, 80s, 160s.
  const next = new Date(Date.now() + 10_000 * 2 ** (attempts - 1)).toISOString();
  run(
    `UPDATE _sr_webhook_deliveries SET status = ?, attempts = ?, next_attempt_at = ?, response_status = ?, response_body = ?, duration_ms = ?, error = ?, updated_at = ? WHERE id = ?`,
    [giveUp ? "failed" : "retrying", attempts, next, status, body, duration, error, now(), id],
  );
}

export async function processQueue() {
  // Stopping: queued deliveries stay in the database and go out after the restart.
  if (running || isStopping()) return;
  running = true;
  try {
    const due = all(`SELECT * FROM _sr_webhook_deliveries WHERE status IN ('pending', 'retrying') AND next_attempt_at <= ? ORDER BY id LIMIT 20`, [now()]);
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

export function redeliver(id: number) {
  const d = get(`SELECT * FROM _sr_webhook_deliveries WHERE id = ?`, [id]);
  if (!d) return null;
  const res = run(
    `INSERT INTO _sr_webhook_deliveries (webhook_id, event, model, payload, status, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
    [d.webhook_id, d.event, d.model, d.payload, now(), now(), now()],
  );
  setImmediate(processQueue);
  return Number(res.lastInsertRowid);
}

export function sendTestEvent(webhookId: number) {
  const hook = get<WebhookRow>(`SELECT * FROM _sr_webhooks WHERE id = ?`, [webhookId]);
  if (!hook) return null;
  const payload = { event: `${hook.model}.test`, model: hook.model, id: null, data: { ping: true }, timestamp: now() };
  const res = run(
    `INSERT INTO _sr_webhook_deliveries (webhook_id, event, model, payload, status, next_attempt_at, created_at, updated_at) VALUES (?, 'test', ?, ?, 'pending', ?, ?, ?)`,
    [hook.id, hook.model, payload, now(), now(), now()],
  );
  setImmediate(processQueue);
  return Number(res.lastInsertRowid);
}

export function startWebhookWorker() {
  const timer = setInterval(() => processQueue().catch((e) => console.error("[stingray] webhook worker:", e)), 2000);
  timer.unref();
}
