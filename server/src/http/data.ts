import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { bus, type ChangeEvent } from "../core/events.js";
import { bulkCreate, bulkDelete, bulkUpdate, createRecord, deleteRecord, updateRecord } from "../core/mutations.js";
import { authorize, canAccess } from "../core/permissions.js";
import { findOne, matchesFilter, query } from "../core/query.js";
import { getModel, hasModel, listModels } from "../core/registry.js";
import { HttpError } from "../core/types.js";
import { executeGraphQL, getSDL } from "../api/graphql.js";
import { body, type AppEnv } from "./env.js";

/** REST: mutations plus POST /query. No query-string parameters anywhere. */
export const dataRoutes = new Hono<AppEnv>()
  .post("/:model/query", async (c) => c.json(await query(c.get("ctx"), c.req.param("model"), await body(c))))
  .post("/:model/bulkCreate", async (c) => {
    const b = await body(c);
    return c.json({ data: await bulkCreate(c.get("ctx"), c.req.param("model"), b.items ?? b) });
  })
  .post("/:model/bulkUpdate", async (c) => c.json({ data: await bulkUpdate(c.get("ctx"), c.req.param("model"), await body(c)) }))
  .post("/:model/bulkDelete", async (c) => c.json({ data: await bulkDelete(c.get("ctx"), c.req.param("model"), await body(c)) }))
  .post("/:model", async (c) => c.json({ data: await createRecord(c.get("ctx"), c.req.param("model"), await body(c)) }, 201))
  .get("/:model/:id", async (c) => {
    const row = await findOne(c.get("ctx"), c.req.param("model"), c.req.param("id"));
    if (!row) throw new HttpError(404, "Not found");
    return c.json({ data: row });
  })
  .patch("/:model/:id", async (c) => c.json({ data: await updateRecord(c.get("ctx"), c.req.param("model"), c.req.param("id"), await body(c)) }))
  .delete("/:model/:id", async (c) => c.json({ data: await deleteRecord(c.get("ctx"), c.req.param("model"), c.req.param("id")) }));

export const graphqlRoutes = new Hono<AppEnv>()
  .post("/", async (c) => c.json(await executeGraphQL(c.get("ctx"), await body(c))))
  .get("/schema.graphql", (c) => c.text(getSDL()));

/** Server-Sent Events: GET /realtime?models=a,b (token via Authorization or ?access_token=). */
export const realtimeRoutes = new Hono<AppEnv>().get("/", (c) => {
  const ctx = c.get("ctx");
  const requested = (c.req.query("models") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const models = (requested.length ? requested : listModels().map((m) => m.name)).filter((m) => hasModel(m) && getModel(m).realtime && canAccess(ctx, m, "read"));
  if (requested.length && !models.length) throw new HttpError(403, "No readable model in this subscription");

  return streamSSE(c, async (stream) => {
    const queue: ChangeEvent[] = [];
    let wake: (() => void) | null = null;
    const listener = (e: ChangeEvent) => {
      if (!models.includes(e.model)) return;
      queue.push(e);
      wake?.();
    };
    bus.on("change", listener);
    let open = true;
    stream.onAbort(() => {
      open = false;
      bus.off("change", listener);
      wake?.();
    });
    await stream.writeSSE({ event: "ready", data: JSON.stringify({ models }) });
    const ping = setInterval(() => wake?.(), 25_000);
    try {
      while (open) {
        if (!queue.length) {
          await new Promise<void>((r) => (wake = r));
          wake = null;
          if (!queue.length && open) {
            await stream.writeSSE({ event: "ping", data: String(Date.now()) });
            continue;
          }
        }
        const e = queue.shift();
        if (!e) continue;
        const model = getModel(e.model);
        let grant;
        try {
          grant = authorize(ctx, e.model, "read");
        } catch {
          continue;
        }
        // Row-level security: deletions carry only the id, others are checked against the filter.
        if (e.event !== "delete" && grant.filter && !matchesFilter(ctx, model, e.id, grant.filter)) continue;
        const record = e.record ? { ...e.record } : null;
        if (record) for (const h of grant.hidden) delete record[h];
        await stream.writeSSE({ event: "change", id: `${Date.now()}`, data: JSON.stringify({ model: e.model, event: e.event, id: e.id, record, at: e.at }) });
      }
    } finally {
      clearInterval(ping);
      bus.off("change", listener);
    }
  });
});
