/**
 * Custom endpoints, mounted under /custom. They get the same auth context (c.get("ctx")),
 * rate limiting and services (query builder, mutations, cache, raw db) as the core API.
 */
import type { Hono } from "hono";
import type { AppEnv } from "../../server/src/http/env.js";
import type { StingrayServices } from "../../server/src/index.js";

export default function register(router: Hono<AppEnv>, s: StingrayServices) {
  router.get("/ping", (c) => c.json({ pong: true, as: c.get("ctx").role }));

  // Example: aggregate stats of any model through the raw database.
  router.post("/stats/:model", async (c) => {
    const ctx = c.get("ctx");
    if (ctx.role !== "admin") throw new s.HttpError(403, "Admin only");
    const model = c.req.param("model");
    const res = await s.query(ctx, model, { limit: 1 });
    return c.json({ model, total: res.meta.total });
  });
}
