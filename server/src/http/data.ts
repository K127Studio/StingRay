import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { bus, type ChangeEvent } from "../core/events.js";
import {
  bulkCreate,
  bulkDelete,
  bulkUpdate,
  cancelSchedule,
  createRecord,
  deleteRecord,
  discardDraft,
  publishRecord,
  requestChanges,
  saveDraft,
  singletonId,
  submitForReview,
  unpublishRecord,
  updateRecord,
  upsertSingleton,
} from "../core/mutations.js";
import { authorize, canAccess, seesDrafts, stripFields } from "../core/permissions.js";
import { findOne, matchesFilter, query } from "../core/query.js";
import { getModel, hasModel, listModels } from "../core/registry.js";
import { appsReply } from "../core/requestinfo.js";
import { HttpError } from "../core/types.js";
import { verifyRecordPassword } from "../core/verify.js";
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
  /* Models with a password field: is this the password of that record? */
  .post("/:model/verify", async (c) => c.json({ data: await verifyRecordPassword(c.get("ctx"), c.req.param("model"), await body(c)) }))
  .post("/:model", async (c) => c.json({ data: await createRecord(c.get("ctx"), c.req.param("model"), await body(c)), ...appsReply() }, 201))
  /* Singletons: one record, read and written without an id. */
  .get("/:model/single", async (c) => {
    const model = getModel(c.req.param("model"));
    if (!model.singleton) throw new HttpError(400, `${model.name} is not a singleton`);
    const id = await singletonId(model);
    const row = id === null ? null : await findOne(c.get("ctx"), model.name, id, { locale: c.req.query("locale"), richText: c.req.query("richText") as any });
    return c.json({ data: row });
  })
  .put("/:model/single", async (c) => c.json({ data: await upsertSingleton(c.get("ctx"), c.req.param("model"), await body(c)), ...appsReply() }))
  /* Drafts, publishing and review (models with drafts on). */
  .post("/:model/:id/draft", async (c) => c.json({ data: await saveDraft(c.get("ctx"), c.req.param("model"), c.req.param("id"), await body(c)), ...appsReply() }))
  .delete("/:model/:id/draft", async (c) => c.json({ data: await discardDraft(c.get("ctx"), c.req.param("model"), c.req.param("id")) }))
  .post("/:model/:id/publish", async (c) => {
    const b = await body(c).catch(() => ({}));
    return c.json({ data: await publishRecord(c.get("ctx"), c.req.param("model"), c.req.param("id"), { at: b?.at }) });
  })
  .post("/:model/:id/unpublish", async (c) => c.json({ data: await unpublishRecord(c.get("ctx"), c.req.param("model"), c.req.param("id")) }))
  .delete("/:model/:id/schedule", async (c) => c.json({ data: await cancelSchedule(c.get("ctx"), c.req.param("model"), c.req.param("id")) }))
  .post("/:model/:id/submit", async (c) => {
    const b = await body(c).catch(() => ({}));
    return c.json({ data: await submitForReview(c.get("ctx"), c.req.param("model"), c.req.param("id"), b?.note) });
  })
  .post("/:model/:id/request-changes", async (c) => {
    const b = await body(c);
    return c.json({ data: await requestChanges(c.get("ctx"), c.req.param("model"), c.req.param("id"), b?.comment) });
  })
  .get("/:model/:id", async (c) => {
    const row = await findOne(c.get("ctx"), c.req.param("model"), c.req.param("id"), { locale: c.req.query("locale"), richText: c.req.query("richText") as any });
    if (!row) throw new HttpError(404, "Not found");
    return c.json({ data: row });
  })
  .patch("/:model/:id", async (c) => c.json({ data: await updateRecord(c.get("ctx"), c.req.param("model"), c.req.param("id"), await body(c)), ...appsReply() }))
  .delete("/:model/:id", async (c) => c.json({ data: await deleteRecord(c.get("ctx"), c.req.param("model"), c.req.param("id")) }));

export const graphqlRoutes = new Hono<AppEnv>()
  .post("/", async (c) => {
    const result = await executeGraphQL(c.get("ctx"), await body(c));
    const extra = appsReply();
    return c.json(extra.apps ? { ...result, extensions: extra } : result);
  })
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
    const end = () => {
      open = false;
      bus.off("change", listener);
      wake?.();
    };
    stream.onAbort(end);
    // A stopping server ends the stream; clients reconnect on their own.
    bus.once("shutdown", end);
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
        if (e.event !== "delete" && grant.filter && !await matchesFilter(ctx, model, e.id, grant.filter)) continue;
        // Drafts stay with those who may see them: others hear about a record once it is published (and when it is unpublished).
        if (model.drafts && !seesDrafts(ctx, model.name) && e.event !== "delete" && e.event !== "unpublish" && e.record?._status !== "published") continue;
        const record = e.record ? stripFields({ ...e.record }, grant.hidden) : null;
        if (record && !seesDrafts(ctx, model.name)) delete record._draft;
        // An unpublished record is a draft again: subscribers learn it went away, not what it contains.
        const sent = e.event === "unpublish" && !seesDrafts(ctx, model.name) ? null : record;
        await stream.writeSSE({ event: "change", id: `${Date.now()}`, data: JSON.stringify({ model: e.model, event: e.event, id: e.id, record: sent, at: e.at }) });
      }
    } finally {
      clearInterval(ping);
      bus.off("change", listener);
      bus.off("shutdown", end);
    }
  });
});
