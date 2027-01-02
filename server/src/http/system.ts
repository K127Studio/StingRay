import { Hono } from "hono";
import { createApiKey, hashPassword } from "../core/auth.js";
import { cache } from "../core/cache.js";
import { setStats } from "../core/sets.js";
import { getAll, getOne, q, run, now, insert, database } from "../lib/db/index.js";
import { newWebhookSecret, redeliver, sendTestEvent } from "../core/events.js";
import { listHooks } from "../core/hooks.js";
import { introspect, listUnmanagedTables } from "../core/introspect.js";
import { acquireLock, addComment, commentTarget, deleteComment, listComments, lockHolder, releaseLock, resolveComment } from "../core/collab.js";
import { issuePreviewToken, previewUrl } from "../core/preview.js";
import { matchesFilter, rawRecord } from "../core/query.js";
import { inviteUser, resendInvite } from "../core/invites.js";
import { backupFile, createBackup, deleteBackup, listBackups, loadBackupSettings, restoreBackup, saveBackupSettings } from "../core/backup.js";
import { createReadStream, statSync } from "node:fs";
import { Readable } from "node:stream";
import { deleteAutomation, getAutomation, listAutomations, listRuns, runAutomation, saveAutomation } from "../core/automations.js";
import { listRevisions, mergeTranslations, purgeRecord, readTranslations, restoreRecord, rollbackRevision } from "../core/mutations.js";
import { assertCanAssign, assertCanManage, authorize, authorizeWhole, canAccess, canAccessWhole, checkScopes, deleteRole, isAdmin, listRoles, modelAccess, panelLevel, saveRole } from "../core/permissions.js";
import { getComponent, getModel, listComponents, listModels } from "../core/registry.js";
import { applySchema, deleteComponent, deleteModel, exportSchema, listMigrations, saveComponent, saveModel } from "../core/schema.js";
import { publicAuth, publicStorage, saveAuth, saveStorage } from "../core/settingsecrets.js";
import { getSetting, setSetting } from "../core/system.js";
import { BUILTIN_PAGINATION, effectivePagination, globalPagination, HARD_MAX_LIMIT, saveGlobalPagination } from "../core/pagination.js";
import { localFileExists, startSwitch, switchStatus } from "../core/dbswitch.js";
import { fixedByEnvironment } from "../lib/db/open.js";
import { activeDatabase, DEFAULT_PORTS, maskDatabase, saveDatabase, testDatabase } from "../core/database.js";
import { exportModel, importModel } from "../core/transfer.js";
import { connectResult, disconnect, startConnect } from "../core/apps/connect.js";
import { listAppRuns, retryRun, runOnRecord, testApp } from "../core/apps/runner.js";
import { deleteConnection, getAppDetails, installApp, listApps, removeApp, saveConnection, saveSettings, setAppEnabled, updateApp } from "../core/apps/store.js";
import { HttpError, type RequestContext } from "../core/types.js";
import { generateClient, generateTypes } from "../api/typegen.js";
import { getSDL } from "../api/graphql.js";
import { OAUTH_PRESETS } from "./auth.js";
import { panelAccess } from "./access.js";
import { auditMeta, body, type AppEnv } from "./env.js";
import { mediaRoutes } from "./media.js";
import { config, PANEL_API, publicLink } from "../config.js";
import { aiUsage, publicAi, saveAi, testAi } from "../core/ai/index.js";
import { AI_PROVIDERS } from "../core/ai/registry.js";
import { cleanConditions } from "../core/conditions.js";
import { EMAIL_METHODS, SENDER_FIELDS } from "../core/email/registry.js";
import { sendEmail } from "../core/email/send.js";
import { loadPublicEmailConfig, saveEmailConfig } from "../core/email/store.js";
import { audit, auditStatus, flushAudit, recentAudit, testLogStorage } from "../core/audit.js";
import { publicSecurity, saveSecurity } from "../core/security.js";
import { adminReset as resetTwoFactor } from "../core/twofactor.js";
import { loadAppearance, saveAppearance } from "../core/appearance.js";

const json = (v: string | null) => (v ? JSON.parse(v) : null);
const count = async (table: string) => ((await getOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${q(table)}`))?.n ?? 0) as number;

/** Reading something attached to a record needs the record itself: same row filter, same hidden fields. */
async function readable(ctx: RequestContext, name: string, id: string) {
  const model = getModel(name);
  const grant = authorize(ctx, model.name, "read");
  if (!await matchesFilter(ctx, model, id, grant.filter)) throw new HttpError(404, "Not found");
  return { model, hidden: grant.hidden };
}
async function editableRecord(ctx: RequestContext, name: string, id: string) {
  const model = getModel(name);
  if (!await matchesFilter(ctx, model, id, authorize(ctx, model.name, "update").filter)) throw new HttpError(404, "Not found");
}
async function userRole(id: number) {
  const user = await getOne<{ role: string }>(`SELECT role FROM _sr_users WHERE id = ?`, [id]);
  if (!user) throw new HttpError(404, "User not found");
  return user.role;
}
/** Addresses and headers of webhooks often hold a token: who may only look sees where they go, no more. */
const shortUrl = (url: string) => {
  try {
    const u = new URL(url);
    return u.pathname.length > 1 || u.search ? `${u.origin}/•••` : u.origin;
  } catch {
    return "•••";
  }
};

export const systemRoutes = new Hono<AppEnv>()
  .use("*", panelAccess)
  // Every write from the panel goes to the activity log (when it is on): method, path, outcome.
  .use("*", async (c, next) => {
    if (c.req.method === "GET") return next();
    let status = 500;
    try {
      await next();
      status = c.res.status;
    } catch (error) {
      status = (error as any)?.status ?? 500;
      throw error;
    } finally {
      audit(`ADMIN_${c.req.method}`, { path: c.req.path, status }, auditMeta(c));
    }
  })

  /* ---------- overview */
  .get("/overview", async (c) => {
    const models = await Promise.all(listModels().map(async (m) => {
      let rows = 0;
      try {
        rows = await count(m.table);
      } catch {
        /* table missing */
      }
      return { name: m.name, rows, cache: m.cache, softDelete: m.softDelete, introspected: !!m.introspected };
    }));
    const deliveries = await getAll(`SELECT status, COUNT(*) AS n FROM _sr_webhook_deliveries GROUP BY status`);
    const recent = (await getAll(`SELECT id, model, record_id, action, actor, created_at FROM _sr_revisions ORDER BY id DESC LIMIT 200`)).filter((r) => listModels().some((m) => m.name === r.model) ? canAccess(c.get("ctx"), r.model, "read") : isAdmin(c.get("ctx"))).slice(0, 12);
    // Publishing across the models with drafts: waiting for approval, scheduled, next go-live.
    let review: { models: number; waiting: number; scheduled: number; nextAt: string | null } | null = null;
    for (const m of listModels().filter((x) => x.drafts)) {
      review ??= { models: 0, waiting: 0, scheduled: 0, nextAt: null };
      review.models++;
      try {
        const live = m.softDelete ? ` AND "deleted_at" IS NULL` : "";
        const r = await getOne<{ waiting: number; scheduled: number; next: string | null }>(
          `SELECT COUNT(*) FILTER (WHERE "_status" = 'in_review' OR "_draft" LIKE '%"__review":true%') AS waiting, COUNT("_publish_at") AS scheduled, MIN("_publish_at") AS next FROM ${q(m.table)} WHERE TRUE${live}`,
        );
        review.waiting += r?.waiting ?? 0;
        review.scheduled += r?.scheduled ?? 0;
        if (r?.next && (!review.nextAt || r.next < review.nextAt)) review.nextAt = r.next;
      } catch {
        /* table missing */
      }
    }
    return c.json({
      review,
      env: config.env,
      database: database.kind,
      models,
      counts: { users: await count("_sr_users"), apiKeys: await count("_sr_api_keys"), webhooks: await count("_sr_webhooks"), media: await count("_sr_media"), migrations: await count("_sr_migrations") },
      deliveries: Object.fromEntries(deliveries.map((d) => [d.status, d.n])),
      cache: cache.stats(),
      recent,
      hooks: listHooks(),
    });
  })

  /* ---------- schema */
  .get("/models", (c) =>
    c.json({
      models: listModels().map((m) => ({
        ...m,
        effectivePagination: effectivePagination(m),
        // What this person may do with its records, for the buttons of the panel.
        access: modelAccess(c.get("ctx"), m.name),
      })),
      components: listComponents(),
      env: config.env,
      database: database.kind,
      pagination: { global: globalPagination(), builtin: BUILTIN_PAGINATION, hardMax: HARD_MAX_LIMIT },
    }),
  )
  .get("/models/:name", (c) => c.json(getModel(c.req.param("name"))))
  .put("/models/:name", async (c) => {
    const b = await body(c);
    const def = b.model ?? b;
    if (def.name !== c.req.param("name")) throw new HttpError(400, "Model name mismatch");
    return c.json(await saveModel(def, { renames: b.renames, inverse: b.inverse }));
  })
  .delete("/models/:name", async (c) => {
    await deleteModel(c.req.param("name"), { dropTable: c.req.query("keepTable") !== "1" });
    return c.json({ ok: true });
  })
  .get("/tables", async (c) => c.json({ unmanaged: await listUnmanagedTables() }))
  .post("/introspect", async (c) => c.json(await introspect(await body(c))))
  .get("/components/:name", (c) => c.json(getComponent(c.req.param("name"))))
  .put("/components/:name", async (c) => c.json(await saveComponent({ ...(await body(c)), name: c.req.param("name") })))
  .delete("/components/:name", async (c) => {
    await deleteComponent(c.req.param("name"));
    return c.json({ ok: true });
  })
  .get("/migrations", async (c) => c.json({ env: config.env, migrations: await listMigrations() }))
  .get("/schema/export", (c) => {
    c.header("content-disposition", `attachment; filename="stingray.schema.json"`);
    return c.json(exportSchema());
  })
  .post("/schema/apply", async (c) => {
    const b = await body(c);
    return c.json({ report: await applySchema(b.schema ?? b, { dryRun: !!b.dryRun }) });
  })
  .get("/graphql/sdl", (c) => c.text(getSDL()))

  /* ---------- roles & users */
  .get("/roles", (c) => c.json(listRoles()))
  .put("/roles/:name", async (c) => {
    await saveRole(c.get("ctx"), { ...(await body(c)), name: c.req.param("name") });
    return c.json({ ok: true });
  })
  .delete("/roles/:name", async (c) => {
    await deleteRole(c.get("ctx"), c.req.param("name"));
    return c.json({ ok: true });
  })
  .get("/users", async (c) =>
    c.json(
      (await getAll(`SELECT id, email, role, provider, disabled, created_at, last_login_at, two_factor_method, two_factor_enabled_at, invited_at, password_hash IS NOT NULL AS has_password FROM _sr_users ORDER BY id`)).map((u) => ({
        ...u,
        has_password: !!u.has_password,
        invite_pending: !!u.invited_at && !u.has_password,
      })),
    ),
  )
  .post("/users/invite", async (c) => c.json(await inviteUser(c.get("ctx"), await body(c)), 201))
  .post("/users/:id/invite", async (c) => c.json(await resendInvite(c.get("ctx"), Number(c.req.param("id")))))
  .post("/users", async (c) => {
    const b = await body(c);
    if (!b.email || !b.password) throw new HttpError(400, "email and password required");
    const role = String(b.role ?? "");
    assertCanAssign(c.get("ctx"), role);
    if (await getOne(`SELECT 1 FROM _sr_users WHERE ${database.sql.sameText("email")}`, [b.email])) throw new HttpError(409, "A user with this email already exists");
    const newId = await insert(`INSERT INTO _sr_users (email, password_hash, role, provider, created_at) VALUES (?, ?, ?, 'local', ?)`, [b.email, hashPassword(b.password), role, now()]);
    return c.json({ id: newId }, 201);
  })
  .patch("/users/:id", async (c) => {
    const b = await body(c);
    const id = Number(c.req.param("id"));
    const role = await userRole(id);
    assertCanManage(c.get("ctx"), role);
    if (b.role !== undefined && b.role !== role) {
      if (id === c.get("ctx").user?.id) throw new HttpError(400, "You cannot change your own role");
      assertCanAssign(c.get("ctx"), String(b.role));
      await run(`UPDATE _sr_users SET role = ? WHERE id = ?`, [b.role, id]);
    }
    if (b.disabled !== undefined) {
      if (id === c.get("ctx").user?.id && b.disabled) throw new HttpError(400, "You cannot disable yourself");
      await run(`UPDATE _sr_users SET disabled = ? WHERE id = ?`, [b.disabled ? 1 : 0, id]);
      if (b.disabled) await run(`UPDATE _sr_refresh_tokens SET revoked = 1 WHERE user_id = ?`, [id]);
    }
    if (b.password) await run(`UPDATE _sr_users SET password_hash = ? WHERE id = ?`, [hashPassword(b.password), id]);
    return c.json({ ok: true });
  })
  .delete("/users/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (id === c.get("ctx").user?.id) throw new HttpError(400, "You cannot delete yourself");
    assertCanManage(c.get("ctx"), await userRole(id));
    await run(`DELETE FROM _sr_users WHERE id = ?`, [id]);
    return c.json({ ok: true });
  })

  /* ---------- API keys */
  .get("/api-keys", async (c) =>
    c.json(
      (await getAll(`SELECT id, name, prefix, scopes, ip_whitelist, rate_limit, expires_at, revoked, created_at, last_used_at FROM _sr_api_keys ORDER BY id DESC`)).map((k) => ({
        ...k,
        scopes: json(k.scopes),
        ip_whitelist: json(k.ip_whitelist),
        rate_limit: json(k.rate_limit),
      })),
    ),
  )
  .post("/api-keys", async (c) => {
    const b = await body(c);
    if (!b.name) throw new HttpError(400, "name required");
    return c.json(await createApiKey({ ...b, scopes: checkScopes(c.get("ctx"), b.scopes) }), 201);
  })
  .patch("/api-keys/:id", async (c) => {
    const b = await body(c);
    const id = Number(c.req.param("id"));
    const key = await getOne<{ scopes: string }>(`SELECT scopes FROM _sr_api_keys WHERE id = ?`, [id]);
    if (!key) throw new HttpError(404, "API key not found");
    // Anyone who manages keys may revoke one; changing it takes at least the access it gives.
    if (!isAdmin(c.get("ctx")) && Object.keys(b).some((k) => k !== "revoked" || !b.revoked)) checkScopes(c.get("ctx"), json(key.scopes) ?? {});
    if (b.revoked !== undefined) await run(`UPDATE _sr_api_keys SET revoked = ? WHERE id = ?`, [b.revoked ? 1 : 0, id]);
    if (b.scopes) await run(`UPDATE _sr_api_keys SET scopes = ? WHERE id = ?`, [checkScopes(c.get("ctx"), b.scopes), id]);
    cache.clear();
    if (b.ipWhitelist) await run(`UPDATE _sr_api_keys SET ip_whitelist = ? WHERE id = ?`, [b.ipWhitelist, id]);
    if (b.rateLimit !== undefined) await run(`UPDATE _sr_api_keys SET rate_limit = ? WHERE id = ?`, [b.rateLimit, id]);
    if (b.expiresAt !== undefined) await run(`UPDATE _sr_api_keys SET expires_at = ? WHERE id = ?`, [b.expiresAt || null, id]);
    return c.json({ ok: true });
  })
  .delete("/api-keys/:id", async (c) => {
    await run(`DELETE FROM _sr_api_keys WHERE id = ?`, [Number(c.req.param("id"))]);
    return c.json({ ok: true });
  })

  /* ---------- webhooks */
  .get("/webhooks", async (c) =>
    c.json(
      (await getAll(
        `SELECT w.*, (SELECT COUNT(*) FROM _sr_webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'failed') AS failed,
                (SELECT COUNT(*) FROM _sr_webhook_deliveries d WHERE d.webhook_id = w.id) AS total
         FROM _sr_webhooks w ORDER BY w.id DESC`,
      )).map((w) => ({ ...w, ...(panelLevel(c.get("ctx"), "webhooks") === "write" ? {} : { secret: null, url: shortUrl(w.url) }), events: json(w.events), conditions: json(w.conditions), enabled: !!w.enabled })),
    ),
  )
  .post("/webhooks", async (c) => {
    const b = await body(c);
    if (!b.name || !b.url || !b.model) throw new HttpError(400, "name, url and model required");
    if (!/^https?:\/\//.test(b.url)) throw new HttpError(400, "URL must start with http(s)://");
    const newId = await insert(`INSERT INTO _sr_webhooks (name, url, model, events, conditions, content, secret, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`, [
      b.name,
      b.url,
      b.model,
      b.events ?? ["create", "update", "delete", "publish", "unpublish"],
      cleanConditions(b.conditions),
      b.content === "reference" ? "reference" : "record",
      b.secret || newWebhookSecret(),
      now(),
    ]);
    return c.json({ id: newId }, 201);
  })
  .patch("/webhooks/:id", async (c) => {
    const b = await body(c);
    const id = Number(c.req.param("id"));
    for (const key of ["name", "url", "model"] as const) if (b[key] !== undefined) await run(`UPDATE _sr_webhooks SET ${key} = ? WHERE id = ?`, [b[key], id]);
    if (b.events) await run(`UPDATE _sr_webhooks SET events = ? WHERE id = ?`, [b.events, id]);
    if (b.conditions !== undefined) await run(`UPDATE _sr_webhooks SET conditions = ? WHERE id = ?`, [cleanConditions(b.conditions), id]);
    if (b.content !== undefined) await run(`UPDATE _sr_webhooks SET content = ? WHERE id = ?`, [b.content === "reference" ? "reference" : "record", id]);
    if (b.enabled !== undefined) await run(`UPDATE _sr_webhooks SET enabled = ? WHERE id = ?`, [b.enabled ? 1 : 0, id]);
    if (b.rotateSecret) await run(`UPDATE _sr_webhooks SET secret = ? WHERE id = ?`, [newWebhookSecret(), id]);
    return c.json({ ok: true });
  })
  .delete("/webhooks/:id", async (c) => {
    await run(`DELETE FROM _sr_webhooks WHERE id = ?`, [Number(c.req.param("id"))]);
    return c.json({ ok: true });
  })
  .post("/webhooks/:id/test", async (c) => c.json({ deliveryId: await sendTestEvent(Number(c.req.param("id"))) }))
  .post("/deliveries", async (c) => {
    const b = await body(c);
    const params: unknown[] = [];
    let where = "TRUE";
    if (b.webhookId) {
      where += " AND d.webhook_id = ?";
      params.push(b.webhookId);
    }
    if (b.status) {
      where += " AND d.status = ?";
      params.push(b.status);
    }
    const rows = await getAll(
      `SELECT d.*, w.name AS webhook_name, w.url FROM _sr_webhook_deliveries d JOIN _sr_webhooks w ON w.id = d.webhook_id WHERE ${where} ORDER BY d.id DESC LIMIT ${Math.min(Number(b.limit ?? 100), 500)}`,
      params,
    );
    const write = panelLevel(c.get("ctx"), "webhooks") === "write";
    // The payload is the record: shown to whoever may read it anyway.
    return c.json(rows.map((r) => ({ ...r, url: write ? r.url : shortUrl(r.url), payload: write || ["read", "write"].includes(panelLevel(c.get("ctx"), "content")) ? json(r.payload) : null })));
  })
  .post("/deliveries/:id/redeliver", async (c) => c.json({ deliveryId: await redeliver(Number(c.req.param("id"))) }))

  /* ---------- history & trash */
  .get("/revisions/:model/:id", async (c) => {
    // A deleted model keeps its history, for admins.
    if (!isAdmin(c.get("ctx"))) authorizeWhole(c.get("ctx"), c.req.param("model"), "read");
    return c.json(await listRevisions(c.req.param("model"), c.req.param("id")));
  })
  .post("/revisions/:id/rollback", async (c) => c.json({ data: await rollbackRevision(c.get("ctx"), Number(c.req.param("id"))) }))
  .post("/trash/:model/:id/restore", async (c) => c.json({ data: await restoreRecord(c.get("ctx"), c.req.param("model"), c.req.param("id")) }))
  .delete("/trash/:model/:id", async (c) => c.json(await purgeRecord(c.get("ctx"), c.req.param("model"), c.req.param("id"))))
  /* Live translations by locale; ?draft=1 puts the pending ones on top, as the editor sees them. */
  .get("/translations/:model/:id", async (c) => {
    const { model, hidden } = await readable(c.get("ctx"), c.req.param("model"), c.req.param("id"));
    const live = await readTranslations(model, c.req.param("id"));
    const all = !c.req.query("draft") || !model.drafts ? live : mergeTranslations(live, (await rawRecord(model, c.req.param("id")))?._draft?.__translations);
    return c.json(Object.fromEntries(Object.entries(all).map(([locale, values]) => [locale, Object.fromEntries(Object.entries(values).filter(([k]) => !hidden.includes(k)))])));
  })

  /* ---------- preview, locks, comments, review */
  .post("/preview/:model/:id", async (c) => {
    const model = getModel(c.req.param("model"));
    authorizeWhole(c.get("ctx"), model.name, "read");
    const id = c.req.param("id");
    const record = await rawRecord(model, id);
    if (!record) throw new HttpError(404, "Not found");
    const b = await body(c).catch(() => ({}));
    const { token, expiresAt } = issuePreviewToken(model.name, id, Number(b?.ttl) || undefined);
    return c.json({ token, expiresAt, url: previewUrl(model, record, token), apiUrl: publicLink(`${PANEL_API}/preview/${model.name}/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`) });
  })
  .get("/locks/:model/:id", async (c) => {
    await readable(c.get("ctx"), c.req.param("model"), c.req.param("id"));
    return c.json({ holder: await lockHolder(c.req.param("model"), c.req.param("id")) });
  })
  .post("/locks/:model/:id", async (c) => {
    const b = await body(c).catch(() => ({}));
    await editableRecord(c.get("ctx"), c.req.param("model"), c.req.param("id"));
    return c.json(await acquireLock(c.get("ctx"), c.req.param("model"), c.req.param("id"), !!b?.force));
  })
  .delete("/locks/:model/:id", async (c) => {
    await releaseLock(c.get("ctx"), c.req.param("model"), c.req.param("id"));
    return c.json({ ok: true });
  })
  .get("/comments/:model/:id", async (c) => {
    await readable(c.get("ctx"), c.req.param("model"), c.req.param("id"));
    return c.json(await listComments(c.req.param("model"), c.req.param("id")));
  })
  .post("/comments/:model/:id", async (c) => {
    await readable(c.get("ctx"), c.req.param("model"), c.req.param("id"));
    return c.json(await addComment(c.get("ctx"), c.req.param("model"), c.req.param("id"), (await body(c)).body), 201);
  })
  .patch("/comments/:id", async (c) => {
    const on = await commentTarget(Number(c.req.param("id")));
    await readable(c.get("ctx"), on.model, on.record_id);
    await resolveComment(Number(c.req.param("id")), !!(await body(c)).resolved);
    return c.json({ ok: true });
  })
  .delete("/comments/:id", async (c) => {
    await deleteComment(c.get("ctx"), Number(c.req.param("id")));
    return c.json({ ok: true });
  })
  /** Everything waiting for an approver, and what is scheduled, across models. */
  .get("/review", async (c) => {
    const items: any[] = [];
    for (const m of listModels().filter((x) => x.drafts && canAccessWhole(c.get("ctx"), x.name, "read"))) {
      const label = m.fields.find((f) => f.type === "string")?.name;
      const rows = await getAll(
        `SELECT ${q(m.primaryKey)} AS id, ${label ? `${q(label)} AS label, ` : ""}"_status" AS status, "_publish_at" AS publish_at, "_draft" AS draft${m.timestamps ? ', "updated_at" AS updated_at' : ""} FROM ${q(m.table)}
         WHERE ("_status" = 'in_review' OR "_publish_at" IS NOT NULL OR "_draft" LIKE '%"__review":true%')${m.softDelete ? ' AND "deleted_at" IS NULL' : ""} LIMIT 200`,
      );
      for (const r of rows) items.push({ model: m.name, id: r.id, label: r.label ?? null, status: r.status, publishAt: r.publish_at, inReview: r.status === "in_review" || !!JSON.parse(r.draft ?? "{}").__review, updatedAt: r.updated_at ?? null });
    }
    return c.json(items);
  })

  /* ---------- backups */
  .get("/backups", async (c) => c.json({ settings: loadBackupSettings(), backups: await listBackups() }))
  .put("/backups/settings", async (c) => c.json(await saveBackupSettings(await body(c))))
  .post("/backups", async (c) => {
    const b = await body(c).catch(() => ({}));
    return c.json(await createBackup("manual", b?.content), 201);
  })
  .get("/backups/:name/download", async (c) => {
    const { path, cleanup } = await backupFile(c.req.param("name"));
    const stream = createReadStream(path);
    stream.once("close", cleanup);
    c.header("content-length", String(statSync(path).size));
    c.header("content-type", c.req.param("name").endsWith(".tar.gz") ? "application/gzip" : "application/vnd.sqlite3");
    c.header("content-disposition", `attachment; filename="${c.req.param("name")}"`);
    return c.body(Readable.toWeb(stream) as ReadableStream);
  })
  .post("/backups/:name/restore", async (c) => {
    const result = await restoreBackup(c.req.param("name"));
    audit("BACKUP_RESTORED", { name: c.req.param("name"), content: result.content, files: result.files, safetyBackup: result.safetyBackup }, auditMeta(c));
    return c.json(result);
  })
  .delete("/backups/:name", async (c) => {
    await deleteBackup(c.req.param("name"));
    return c.json({ ok: true });
  })

  /* ---------- apps */
  .get("/apps", async (c) => c.json(await listApps(c.req.query("refresh") === "1")))
  .get("/apps/:id", async (c) => c.json(await getAppDetails(c.req.param("id"))))
  .post("/apps/:id/install", async (c) => {
    await installApp(c.req.param("id"), (await body(c)).version);
    return c.json(await getAppDetails(c.req.param("id")), 201);
  })
  .post("/apps/:id/update", async (c) => {
    await updateApp(c.req.param("id"), (await body(c)).version);
    return c.json(await getAppDetails(c.req.param("id")));
  })
  .delete("/apps/:id", async (c) => {
    await removeApp(c.req.param("id"));
    return c.json({ ok: true });
  })
  .put("/apps/:id/enabled", async (c) => {
    await setAppEnabled(c.req.param("id"), (await body(c)).enabled === true);
    return c.json({ ok: true });
  })
  .put("/apps/:id/settings", async (c) => {
    await saveSettings(c.req.param("id"), await body(c));
    return c.json(await getAppDetails(c.req.param("id")));
  })
  .post("/apps/:id/connect", async (c) => c.json(await startConnect(c.req.param("id"))))
  .get("/apps/:id/connect/:result", (c) => c.json(connectResult(c.req.param("id"), c.req.param("result"))))
  .delete("/apps/:id/connect", async (c) => {
    await disconnect(c.req.param("id"));
    return c.json({ ok: true });
  })
  .post("/apps/:id/test", async (c) => c.json(await testApp(c.req.param("id"))))
  .post("/apps/:id/connections", async (c) => c.json(await saveConnection(c.req.param("id"), null, await body(c)), 201))
  .put("/apps/:id/connections/:connection", async (c) => c.json(await saveConnection(c.req.param("id"), Number(c.req.param("connection")), await body(c))))
  .delete("/apps/:id/connections/:connection", async (c) => {
    await deleteConnection(c.req.param("id"), Number(c.req.param("connection")));
    return c.json({ ok: true });
  })
  .post("/apps/:id/connections/:connection/run", async (c) => c.json(await runOnRecord(c.req.param("id"), Number(c.req.param("connection")), (await body(c)).recordId), 202))
  .get("/apps/:id/runs", async (c) => c.json(await listAppRuns(c.req.param("id"))))
  .post("/apps/:id/runs/:run/retry", async (c) => {
    await retryRun(c.req.param("id"), Number(c.req.param("run")));
    return c.json({ ok: true });
  })

  /* ---------- automations */
  .get("/automations", async (c) => {
    const list = await listAutomations();
    if (panelLevel(c.get("ctx"), "automations") === "write") return c.json(list);
    return c.json(list.map((a: any) => ({ ...a, actions: a.actions?.map((x: any) => (x.type === "webhook" ? { ...x, url: shortUrl(x.url), headers: undefined } : x)) })));
  })
  .post("/automations", async (c) => c.json(await saveAutomation(null, await body(c)), 201))
  .put("/automations/:id", async (c) => c.json(await saveAutomation(Number(c.req.param("id")), await body(c))))
  .delete("/automations/:id", async (c) => {
    await deleteAutomation(Number(c.req.param("id")));
    return c.json({ ok: true });
  })
  .get("/automations/:id/runs", async (c) => c.json(await listRuns(Number(c.req.param("id")))))
  .post("/automations/:id/run", async (c) => {
    const a = await getAutomation(Number(c.req.param("id")));
    const b = await body(c).catch(() => ({}));
    // A manual run can act on a record: { model, id } loads it as the event's record.
    let change: any = null;
    if (b?.model && b?.id !== undefined) {
      const record = await rawRecord(getModel(b.model), b.id);
      if (!record) throw new HttpError(404, "Record not found");
      change = { model: b.model, id: b.id, event: "manual", record, previous: null };
    }
    return c.json(await runAutomation(a, change as any, "manual"));
  })

  /* ---------- settings, cache, hooks */
  // Only these, each without its secrets: email, security and apps have their own routes.
  .get("/settings", (c) =>
    c.json({
      settings: {
        auth: publicAuth(),
        storage: publicStorage(),
        database: maskDatabase(),
        pagination: globalPagination(),
        appearance: loadAppearance(),
        rateLimit: getSetting("rateLimit"),
        cache: getSetting("cache"),
        i18n: getSetting("i18n"),
      },
      oauthPresets: OAUTH_PRESETS,
      oauthCallback: publicLink(`${PANEL_API}/auth/oauth/<provider>/callback`),
    }),
  )
  .get("/security", (c) => c.json({ config: publicSecurity() }))
  .put("/security", async (c) => c.json({ config: await saveSecurity(await body(c)) }))
  .post("/security/logs/test", async (c) => c.json(await testLogStorage()))
  .get("/security/logs", async (c) => {
    if (c.req.query("flush")) await flushAudit();
    return c.json({ entries: recentAudit(), status: auditStatus() });
  })
  .put("/appearance", async (c) => c.json(await saveAppearance(await body(c))))
  .post("/users/:id/2fa/reset", async (c) => {
    assertCanManage(c.get("ctx"), await userRole(Number(c.req.param("id"))));
    return c.json(await resetTwoFactor(Number(c.req.param("id")), auditMeta(c)));
  })
  .get("/ai", async (c) => c.json({ config: publicAi(), providers: AI_PROVIDERS, usage: await aiUsage() }))
  .put("/ai", async (c) => c.json({ config: await saveAi(await body(c)) }))
  .post("/ai/test", async (c) => {
    const { provider, input } = await body(c);
    return c.json(await testAi(provider, input));
  })
  .get("/email", (c) => c.json({ config: loadPublicEmailConfig(), methods: EMAIL_METHODS, senderFields: SENDER_FIELDS }))
  .put("/email", async (c) => c.json({ config: await saveEmailConfig(await body(c)) }))
  .post("/email/test", async (c) => {
    const { to } = await body(c);
    const address = String(to ?? c.get("ctx").user?.email ?? "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new HttpError(400, "A valid recipient is required");
    try {
      await sendEmail({ to: address, subject: "Stingray test email", body: "This is a test email from Stingray. If you can read it, sending works." });
    } catch (error) {
      throw new HttpError(502, (error as Error).message);
    }
    return c.json({ ok: true, to: address });
  })

  /* ---------- external database connection */
  .get("/database", async (c) => c.json({ active: await activeDatabase(), settings: maskDatabase(), defaultPorts: DEFAULT_PORTS, fixed: fixedByEnvironment, localFile: localFileExists(), change: switchStatus() }))
  .get("/database/switch", (c) => c.json(switchStatus()))
  .post("/database/switch", async (c) => {
    if (c.get("ctx").role !== "admin") throw new HttpError(403, "Only an administrator can change the database");
    const input = await body(c);
    const started = await startSwitch(input);
    audit("DATABASE_CHANGED", { to: input.to, data: input.data, replace: !!input.replace }, auditMeta(c));
    return c.json(started, 202);
  })
  .put("/database", async (c) => c.json(await saveDatabase(await body(c))))
  .post("/database/test", async (c) => {
    const input = await body(c).catch(() => undefined);
    return c.json(await testDatabase(input && Object.keys(input).length ? input : undefined));
  })
  .put("/settings/:key", async (c) => {
    const key = c.req.param("key");
    if (key === "pagination") return c.json(await saveGlobalPagination(await body(c)));
    if (key === "auth" || key === "storage") {
      await (key === "auth" ? saveAuth : saveStorage)(await body(c));
      return c.json({ ok: true });
    }
    if (!["rateLimit", "cache", "i18n"].includes(key)) throw new HttpError(400, "Unknown settings key");
    await setSetting(key, await body(c));
    return c.json({ ok: true });
  })
  .get("/cache", (c) => c.json({ ...cache.stats(), filters: setStats() }))
  .post("/cache/clear", (c) => {
    cache.clear();
    cache.resetStats();
    return c.json({ ok: true });
  })
  .get("/hooks", (c) => c.json(listHooks()))

  /* ---------- media */
  .route("/media", mediaRoutes)

  /* ---------- import / export / SDK */
  .get("/data/:model/export", async (c) => {
    const format = c.req.query("format") === "json" ? "json" : "csv";
    const model = c.req.param("model");
    authorizeWhole(c.get("ctx"), model, "read");
    c.header("content-disposition", `attachment; filename="${model}.${format}"`);
    c.header("content-type", format === "json" ? "application/json" : "text/csv; charset=utf-8");
    return c.body(await exportModel(model, format));
  })
  .post("/data/:model/import", async (c) => c.json(await importModel(c.get("ctx"), c.req.param("model"), await body(c))))
  .get("/sdk/types.ts", (c) => {
    c.header("content-type", "text/plain; charset=utf-8");
    return c.body(generateTypes());
  })
  .get("/sdk/client.ts", (c) => {
    c.header("content-type", "text/plain; charset=utf-8");
    return c.body(generateClient());
  });
