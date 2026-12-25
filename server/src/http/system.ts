import { Hono } from "hono";
import { createApiKey, hashPassword } from "../core/auth.js";
import { cache } from "../core/cache.js";
import { all, get, q, run, now } from "../core/db.js";
import { newWebhookSecret, redeliver, sendTestEvent } from "../core/events.js";
import { listHooks } from "../core/hooks.js";
import { introspect, listUnmanagedTables } from "../core/introspect.js";
import { createFolder, deleteFolder, deleteMedia, listFolders, listMedia, replaceMedia, updateFolder, updateMediaInfo, uploadMedia } from "../core/media.js";
import { acquireLock, addComment, deleteComment, listComments, lockHolder, releaseLock, resolveComment } from "../core/collab.js";
import { issuePreviewToken, previewUrl } from "../core/preview.js";
import { rawRecord } from "../core/query.js";
import { inviteUser, resendInvite } from "../core/invites.js";
import { backupFile, createBackup, deleteBackup, listBackups, loadBackupSettings, restoreBackup, saveBackupSettings } from "../core/backup.js";
import { createReadStream, statSync } from "node:fs";
import { Readable } from "node:stream";
import { deleteAutomation, getAutomation, listAutomations, listRuns, runAutomation, saveAutomation } from "../core/automations.js";
import { listRevisions, mergeTranslations, purgeRecord, readTranslations, restoreRecord, rollbackRevision } from "../core/mutations.js";
import { deleteRole, listRoles, saveRole } from "../core/permissions.js";
import { getComponent, getModel, listComponents, listModels } from "../core/registry.js";
import { applySchema, deleteComponent, deleteModel, exportSchema, listMigrations, saveComponent, saveModel } from "../core/schema.js";
import { allSettings, setSetting } from "../core/system.js";
import { BUILTIN_PAGINATION, effectivePagination, globalPagination, HARD_MAX_LIMIT, saveGlobalPagination } from "../core/pagination.js";
import { activeDatabase, DEFAULT_PORTS, maskDatabase, saveDatabase, testDatabase } from "../core/database.js";
import { exportModel, importModel } from "../core/transfer.js";
import { connectResult, disconnect, startConnect } from "../core/apps/connect.js";
import { listAppRuns, retryRun, runOnRecord, testApp } from "../core/apps/runner.js";
import { deleteConnection, getAppDetails, installApp, listApps, removeApp, saveConnection, saveSettings, setAppEnabled, updateApp } from "../core/apps/store.js";
import { HttpError } from "../core/types.js";
import { generateClient, generateTypes } from "../api/typegen.js";
import { getSDL } from "../api/graphql.js";
import { OAUTH_PRESETS } from "./auth.js";
import { adminOnly, auditMeta, body, type AppEnv } from "./env.js";
import { config } from "../config.js";
import { EMAIL_METHODS, SENDER_FIELDS } from "../core/email/registry.js";
import { sendEmail } from "../core/email/send.js";
import { loadPublicEmailConfig, saveEmailConfig } from "../core/email/store.js";
import { audit, auditStatus, flushAudit, recentAudit, testLogStorage } from "../core/audit.js";
import { publicSecurity, saveSecurity } from "../core/security.js";
import { adminReset as resetTwoFactor } from "../core/twofactor.js";
import { loadAppearance, saveAppearance } from "../core/appearance.js";

const json = (v: string | null) => (v ? JSON.parse(v) : null);
const count = (table: string) => (get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${q(table)}`)?.n ?? 0) as number;

export const systemRoutes = new Hono<AppEnv>()
  .use("*", adminOnly)
  // Every admin write goes to the activity log (when it is on): method, path, outcome.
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
  .get("/overview", (c) => {
    const models = listModels().map((m) => {
      let rows = 0;
      try {
        rows = count(m.table);
      } catch {
        /* table missing */
      }
      return { name: m.name, rows, cache: m.cache, softDelete: m.softDelete, introspected: !!m.introspected };
    });
    const deliveries = all(`SELECT status, COUNT(*) AS n FROM _sr_webhook_deliveries GROUP BY status`);
    const recent = all(`SELECT id, model, record_id, action, actor, created_at FROM _sr_revisions ORDER BY id DESC LIMIT 12`);
    // Publishing across the models with drafts: waiting for approval, scheduled, next go-live.
    let review: { models: number; waiting: number; scheduled: number; nextAt: string | null } | null = null;
    for (const m of listModels().filter((x) => x.drafts)) {
      review ??= { models: 0, waiting: 0, scheduled: 0, nextAt: null };
      review.models++;
      try {
        const live = m.softDelete ? ` AND "deleted_at" IS NULL` : "";
        const r = get<{ waiting: number; scheduled: number; next: string | null }>(
          `SELECT SUM("_status" = 'in_review' OR "_draft" LIKE '%"__review":true%') AS waiting, SUM("_publish_at" IS NOT NULL) AS scheduled, MIN("_publish_at") AS next FROM ${q(m.table)} WHERE 1${live}`,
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
      models,
      counts: { users: count("_sr_users"), apiKeys: count("_sr_api_keys"), webhooks: count("_sr_webhooks"), media: count("_sr_media"), migrations: count("_sr_migrations") },
      deliveries: Object.fromEntries(deliveries.map((d) => [d.status, d.n])),
      cache: cache.stats(),
      recent,
      hooks: listHooks(),
    });
  })

  /* ---------- schema */
  .get("/models", (c) =>
    c.json({
      models: listModels().map((m) => ({ ...m, effectivePagination: effectivePagination(m) })),
      components: listComponents(),
      env: config.env,
      pagination: { global: globalPagination(), builtin: BUILTIN_PAGINATION, hardMax: HARD_MAX_LIMIT },
    }),
  )
  .get("/models/:name", (c) => c.json(getModel(c.req.param("name"))))
  .put("/models/:name", async (c) => {
    const b = await body(c);
    const def = b.model ?? b;
    if (def.name !== c.req.param("name")) throw new HttpError(400, "Model name mismatch");
    return c.json(saveModel(def, { renames: b.renames, inverse: b.inverse }));
  })
  .delete("/models/:name", (c) => {
    deleteModel(c.req.param("name"), { dropTable: c.req.query("keepTable") !== "1" });
    return c.json({ ok: true });
  })
  .get("/tables", (c) => c.json({ unmanaged: listUnmanagedTables() }))
  .post("/introspect", async (c) => c.json(introspect(await body(c))))
  .get("/components/:name", (c) => c.json(getComponent(c.req.param("name"))))
  .put("/components/:name", async (c) => c.json(saveComponent({ ...(await body(c)), name: c.req.param("name") })))
  .delete("/components/:name", (c) => {
    deleteComponent(c.req.param("name"));
    return c.json({ ok: true });
  })
  .get("/migrations", (c) => c.json({ env: config.env, migrations: listMigrations() }))
  .get("/schema/export", (c) => {
    c.header("content-disposition", `attachment; filename="stingray.schema.json"`);
    return c.json(exportSchema());
  })
  .post("/schema/apply", async (c) => {
    const b = await body(c);
    return c.json({ report: applySchema(b.schema ?? b, { dryRun: !!b.dryRun }) });
  })
  .get("/graphql/sdl", (c) => c.text(getSDL()))

  /* ---------- roles & users */
  .get("/roles", (c) => c.json(listRoles()))
  .put("/roles/:name", async (c) => {
    saveRole({ ...(await body(c)), name: c.req.param("name") });
    return c.json({ ok: true });
  })
  .delete("/roles/:name", (c) => {
    deleteRole(c.req.param("name"));
    return c.json({ ok: true });
  })
  .get("/users", (c) =>
    c.json(
      all(`SELECT id, email, role, provider, disabled, created_at, last_login_at, two_factor_method, two_factor_enabled_at, invited_at, password_hash IS NOT NULL AS has_password FROM _sr_users ORDER BY id`).map((u) => ({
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
    const res = run(`INSERT INTO _sr_users (email, password_hash, role, provider, created_at) VALUES (?, ?, ?, 'local', ?)`, [b.email, hashPassword(b.password), b.role ?? "authenticated", now()]);
    return c.json({ id: Number(res.lastInsertRowid) }, 201);
  })
  .patch("/users/:id", async (c) => {
    const b = await body(c);
    const id = Number(c.req.param("id"));
    if (b.role !== undefined) run(`UPDATE _sr_users SET role = ? WHERE id = ?`, [b.role, id]);
    if (b.disabled !== undefined) {
      if (id === c.get("ctx").user?.id && b.disabled) throw new HttpError(400, "You cannot disable yourself");
      run(`UPDATE _sr_users SET disabled = ? WHERE id = ?`, [b.disabled ? 1 : 0, id]);
      if (b.disabled) run(`UPDATE _sr_refresh_tokens SET revoked = 1 WHERE user_id = ?`, [id]);
    }
    if (b.password) run(`UPDATE _sr_users SET password_hash = ? WHERE id = ?`, [hashPassword(b.password), id]);
    return c.json({ ok: true });
  })
  .delete("/users/:id", (c) => {
    const id = Number(c.req.param("id"));
    if (id === c.get("ctx").user?.id) throw new HttpError(400, "You cannot delete yourself");
    run(`DELETE FROM _sr_users WHERE id = ?`, [id]);
    return c.json({ ok: true });
  })

  /* ---------- API keys */
  .get("/api-keys", (c) =>
    c.json(
      all(`SELECT id, name, prefix, scopes, ip_whitelist, rate_limit, expires_at, revoked, created_at, last_used_at FROM _sr_api_keys ORDER BY id DESC`).map((k) => ({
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
    return c.json(createApiKey(b), 201);
  })
  .patch("/api-keys/:id", async (c) => {
    const b = await body(c);
    const id = Number(c.req.param("id"));
    if (b.revoked !== undefined) run(`UPDATE _sr_api_keys SET revoked = ? WHERE id = ?`, [b.revoked ? 1 : 0, id]);
    if (b.scopes) run(`UPDATE _sr_api_keys SET scopes = ? WHERE id = ?`, [b.scopes, id]);
    if (b.ipWhitelist) run(`UPDATE _sr_api_keys SET ip_whitelist = ? WHERE id = ?`, [b.ipWhitelist, id]);
    if (b.rateLimit !== undefined) run(`UPDATE _sr_api_keys SET rate_limit = ? WHERE id = ?`, [b.rateLimit, id]);
    if (b.expiresAt !== undefined) run(`UPDATE _sr_api_keys SET expires_at = ? WHERE id = ?`, [b.expiresAt || null, id]);
    return c.json({ ok: true });
  })
  .delete("/api-keys/:id", (c) => {
    run(`DELETE FROM _sr_api_keys WHERE id = ?`, [Number(c.req.param("id"))]);
    return c.json({ ok: true });
  })

  /* ---------- webhooks */
  .get("/webhooks", (c) =>
    c.json(
      all(
        `SELECT w.*, (SELECT COUNT(*) FROM _sr_webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'failed') AS failed,
                (SELECT COUNT(*) FROM _sr_webhook_deliveries d WHERE d.webhook_id = w.id) AS total
         FROM _sr_webhooks w ORDER BY w.id DESC`,
      ).map((w) => ({ ...w, events: json(w.events), enabled: !!w.enabled })),
    ),
  )
  .post("/webhooks", async (c) => {
    const b = await body(c);
    if (!b.name || !b.url || !b.model) throw new HttpError(400, "name, url and model required");
    if (!/^https?:\/\//.test(b.url)) throw new HttpError(400, "URL must start with http(s)://");
    const res = run(`INSERT INTO _sr_webhooks (name, url, model, events, secret, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)`, [
      b.name,
      b.url,
      b.model,
      b.events ?? ["create", "update", "delete", "publish", "unpublish"],
      b.secret || newWebhookSecret(),
      now(),
    ]);
    return c.json({ id: Number(res.lastInsertRowid) }, 201);
  })
  .patch("/webhooks/:id", async (c) => {
    const b = await body(c);
    const id = Number(c.req.param("id"));
    for (const key of ["name", "url", "model"] as const) if (b[key] !== undefined) run(`UPDATE _sr_webhooks SET ${key} = ? WHERE id = ?`, [b[key], id]);
    if (b.events) run(`UPDATE _sr_webhooks SET events = ? WHERE id = ?`, [b.events, id]);
    if (b.enabled !== undefined) run(`UPDATE _sr_webhooks SET enabled = ? WHERE id = ?`, [b.enabled ? 1 : 0, id]);
    if (b.rotateSecret) run(`UPDATE _sr_webhooks SET secret = ? WHERE id = ?`, [newWebhookSecret(), id]);
    return c.json({ ok: true });
  })
  .delete("/webhooks/:id", (c) => {
    run(`DELETE FROM _sr_webhooks WHERE id = ?`, [Number(c.req.param("id"))]);
    return c.json({ ok: true });
  })
  .post("/webhooks/:id/test", (c) => c.json({ deliveryId: sendTestEvent(Number(c.req.param("id"))) }))
  .post("/deliveries", async (c) => {
    const b = await body(c);
    const params: unknown[] = [];
    let where = "1";
    if (b.webhookId) {
      where += " AND d.webhook_id = ?";
      params.push(b.webhookId);
    }
    if (b.status) {
      where += " AND d.status = ?";
      params.push(b.status);
    }
    const rows = all(
      `SELECT d.*, w.name AS webhook_name, w.url FROM _sr_webhook_deliveries d JOIN _sr_webhooks w ON w.id = d.webhook_id WHERE ${where} ORDER BY d.id DESC LIMIT ${Math.min(Number(b.limit ?? 100), 500)}`,
      params,
    );
    return c.json(rows.map((r) => ({ ...r, payload: json(r.payload) })));
  })
  .post("/deliveries/:id/redeliver", (c) => c.json({ deliveryId: redeliver(Number(c.req.param("id"))) }))

  /* ---------- history & trash */
  .get("/revisions/:model/:id", (c) => c.json(listRevisions(c.req.param("model"), c.req.param("id"))))
  .post("/revisions/:id/rollback", (c) => c.json({ data: rollbackRevision(c.get("ctx"), Number(c.req.param("id"))) }))
  .post("/trash/:model/:id/restore", (c) => c.json({ data: restoreRecord(c.get("ctx"), c.req.param("model"), c.req.param("id")) }))
  .delete("/trash/:model/:id", (c) => c.json(purgeRecord(c.get("ctx"), c.req.param("model"), c.req.param("id"))))
  /* Live translations by locale; ?draft=1 puts the pending ones on top, as the editor sees them. */
  .get("/translations/:model/:id", (c) => {
    const model = getModel(c.req.param("model"));
    const live = readTranslations(model, c.req.param("id"));
    if (!c.req.query("draft") || !model.drafts) return c.json(live);
    return c.json(mergeTranslations(live, rawRecord(model, c.req.param("id"))?._draft?.__translations));
  })

  /* ---------- preview, locks, comments, review */
  .post("/preview/:model/:id", async (c) => {
    const model = getModel(c.req.param("model"));
    const id = c.req.param("id");
    const record = rawRecord(model, id);
    if (!record) throw new HttpError(404, "Not found");
    const b = await body(c).catch(() => ({}));
    const { token, expiresAt } = issuePreviewToken(model.name, id, Number(b?.ttl) || undefined);
    return c.json({ token, expiresAt, url: previewUrl(model, record, token), apiUrl: `${config.publicUrl.replace(/\/$/, "")}/preview/${model.name}/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}` });
  })
  .get("/locks/:model/:id", (c) => c.json({ holder: lockHolder(c.req.param("model"), c.req.param("id")) }))
  .post("/locks/:model/:id", async (c) => {
    const b = await body(c).catch(() => ({}));
    return c.json(acquireLock(c.get("ctx"), c.req.param("model"), c.req.param("id"), !!b?.force));
  })
  .delete("/locks/:model/:id", (c) => {
    releaseLock(c.get("ctx"), c.req.param("model"), c.req.param("id"));
    return c.json({ ok: true });
  })
  .get("/comments/:model/:id", (c) => c.json(listComments(c.req.param("model"), c.req.param("id"))))
  .post("/comments/:model/:id", async (c) => {
    getModel(c.req.param("model"));
    return c.json(addComment(c.get("ctx"), c.req.param("model"), c.req.param("id"), (await body(c)).body), 201);
  })
  .patch("/comments/:id", async (c) => {
    resolveComment(Number(c.req.param("id")), !!(await body(c)).resolved);
    return c.json({ ok: true });
  })
  .delete("/comments/:id", (c) => {
    deleteComment(c.get("ctx"), Number(c.req.param("id")));
    return c.json({ ok: true });
  })
  /** Everything waiting for an approver, and what is scheduled, across models. */
  .get("/review", (c) => {
    const items: any[] = [];
    for (const m of listModels().filter((x) => x.drafts)) {
      const label = m.fields.find((f) => f.type === "string")?.name;
      const rows = all(
        `SELECT ${q(m.primaryKey)} AS id, ${label ? `${q(label)} AS label, ` : ""}"_status" AS status, "_publish_at" AS publish_at, "_draft" AS draft${m.timestamps ? ', "updated_at" AS updated_at' : ""} FROM ${q(m.table)}
         WHERE ("_status" = 'in_review' OR "_publish_at" IS NOT NULL OR "_draft" LIKE '%"__review":true%')${m.softDelete ? ' AND "deleted_at" IS NULL' : ""} LIMIT 200`,
      );
      for (const r of rows) items.push({ model: m.name, id: r.id, label: r.label ?? null, status: r.status, publishAt: r.publish_at, inReview: r.status === "in_review" || !!JSON.parse(r.draft ?? "{}").__review, updatedAt: r.updated_at ?? null });
    }
    return c.json(items);
  })

  /* ---------- backups */
  .get("/backups", (c) => c.json({ settings: loadBackupSettings(), backups: listBackups() }))
  .put("/backups/settings", async (c) => c.json(saveBackupSettings(await body(c))))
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
  .delete("/apps/:id", (c) => {
    removeApp(c.req.param("id"));
    return c.json({ ok: true });
  })
  .put("/apps/:id/enabled", async (c) => {
    setAppEnabled(c.req.param("id"), (await body(c)).enabled === true);
    return c.json({ ok: true });
  })
  .put("/apps/:id/settings", async (c) => {
    saveSettings(c.req.param("id"), await body(c));
    return c.json(await getAppDetails(c.req.param("id")));
  })
  .post("/apps/:id/connect", (c) => c.json(startConnect(c.req.param("id"))))
  .get("/apps/:id/connect/:result", (c) => c.json(connectResult(c.req.param("id"), c.req.param("result"))))
  .delete("/apps/:id/connect", (c) => {
    disconnect(c.req.param("id"));
    return c.json({ ok: true });
  })
  .post("/apps/:id/test", async (c) => c.json(await testApp(c.req.param("id"))))
  .post("/apps/:id/connections", async (c) => c.json(saveConnection(c.req.param("id"), null, await body(c)), 201))
  .put("/apps/:id/connections/:connection", async (c) => c.json(saveConnection(c.req.param("id"), Number(c.req.param("connection")), await body(c))))
  .delete("/apps/:id/connections/:connection", (c) => {
    deleteConnection(c.req.param("id"), Number(c.req.param("connection")));
    return c.json({ ok: true });
  })
  .post("/apps/:id/connections/:connection/run", async (c) => c.json(runOnRecord(c.req.param("id"), Number(c.req.param("connection")), (await body(c)).recordId), 202))
  .get("/apps/:id/runs", (c) => c.json(listAppRuns(c.req.param("id"))))
  .post("/apps/:id/runs/:run/retry", (c) => {
    retryRun(c.req.param("id"), Number(c.req.param("run")));
    return c.json({ ok: true });
  })

  /* ---------- automations */
  .get("/automations", (c) => c.json(listAutomations()))
  .post("/automations", async (c) => c.json(saveAutomation(null, await body(c)), 201))
  .put("/automations/:id", async (c) => c.json(saveAutomation(Number(c.req.param("id")), await body(c))))
  .delete("/automations/:id", (c) => {
    deleteAutomation(Number(c.req.param("id")));
    return c.json({ ok: true });
  })
  .get("/automations/:id/runs", (c) => c.json(listRuns(Number(c.req.param("id")))))
  .post("/automations/:id/run", async (c) => {
    const a = getAutomation(Number(c.req.param("id")));
    const b = await body(c).catch(() => ({}));
    // A manual run can act on a record: { model, id } loads it as the event's record.
    let change: any = null;
    if (b?.model && b?.id !== undefined) {
      const record = rawRecord(getModel(b.model), b.id);
      if (!record) throw new HttpError(404, "Record not found");
      change = { model: b.model, id: b.id, event: "manual", record, previous: null };
    }
    return c.json(await runAutomation(a, change as any, "manual"));
  })

  /* ---------- settings, cache, hooks */
  // email holds encrypted secrets: never sent raw, its own routes below give the public view.
  .get("/settings", (c) => c.json({ settings: { ...allSettings(), database: maskDatabase(), pagination: globalPagination(), email: undefined, security: undefined, appearance: loadAppearance() }, oauthPresets: OAUTH_PRESETS }))
  .get("/security", (c) => c.json({ config: publicSecurity() }))
  .put("/security", async (c) => c.json({ config: saveSecurity(await body(c)) }))
  .post("/security/logs/test", async (c) => c.json(await testLogStorage()))
  .get("/security/logs", async (c) => {
    if (c.req.query("flush")) await flushAudit();
    return c.json({ entries: recentAudit(), status: auditStatus() });
  })
  .put("/appearance", async (c) => c.json(saveAppearance(await body(c))))
  .post("/users/:id/2fa/reset", (c) => c.json(resetTwoFactor(Number(c.req.param("id")), auditMeta(c))))
  .get("/email", (c) => c.json({ config: loadPublicEmailConfig(), methods: EMAIL_METHODS, senderFields: SENDER_FIELDS }))
  .put("/email", async (c) => c.json({ config: saveEmailConfig(await body(c)) }))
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
  .get("/database", (c) => c.json({ active: activeDatabase(), settings: maskDatabase(), defaultPorts: DEFAULT_PORTS }))
  .put("/database", async (c) => c.json(saveDatabase(await body(c))))
  .post("/database/test", async (c) => {
    const input = await body(c).catch(() => undefined);
    return c.json(await testDatabase(input && Object.keys(input).length ? input : undefined));
  })
  .put("/settings/:key", async (c) => {
    const key = c.req.param("key");
    if (key === "pagination") return c.json(saveGlobalPagination(await body(c)));
    if (!["auth", "rateLimit", "storage", "cache", "i18n"].includes(key)) throw new HttpError(400, "Unknown settings key");
    setSetting(key, await body(c));
    return c.json({ ok: true });
  })
  .get("/cache", (c) => c.json(cache.stats()))
  .post("/cache/clear", (c) => {
    cache.clear();
    cache.resetStats();
    return c.json({ ok: true });
  })
  .get("/hooks", (c) => c.json(listHooks()))

  /* ---------- media */
  .get("/media", (c) => c.json(listMedia(c.req.query("folder"), c.req.query("q"))))
  .get("/media/folders", (c) => c.json(listFolders()))
  .post("/media/folders", async (c) => {
    const b = await body(c);
    return c.json(createFolder(b.name, b.parentId), 201);
  })
  .patch("/media/folders/:id", async (c) => c.json(updateFolder(Number(c.req.param("id")), await body(c))))
  .delete("/media/folders/:id", (c) => {
    deleteFolder(Number(c.req.param("id")));
    return c.json({ ok: true });
  })
  .post("/media", async (c) => {
    const form = await c.req.parseBody({ all: true });
    const files = ([] as unknown[]).concat(form.file ?? form["file[]"] ?? []).filter((f): f is File => f instanceof File);
    if (!files.length) throw new HttpError(400, "No file in field 'file'");
    const out: any[] = [];
    for (const f of files) out.push(await uploadMedia(f, typeof form.alt === "string" ? form.alt : undefined, typeof form.folder === "string" ? form.folder : undefined));
    return c.json(out, 201);
  })
  .post("/media/:id/replace", async (c) => {
    const form = await c.req.parseBody();
    if (!(form.file instanceof File)) throw new HttpError(400, "No file in field 'file'");
    return c.json(await replaceMedia(Number(c.req.param("id")), form.file));
  })
  .patch("/media/:id", async (c) => c.json(updateMediaInfo(Number(c.req.param("id")), await body(c))))
  .delete("/media/:id", async (c) => {
    await deleteMedia(Number(c.req.param("id")));
    return c.json({ ok: true });
  })

  /* ---------- import / export / SDK */
  .get("/data/:model/export", (c) => {
    const format = c.req.query("format") === "json" ? "json" : "csv";
    const model = c.req.param("model");
    c.header("content-disposition", `attachment; filename="${model}.${format}"`);
    c.header("content-type", format === "json" ? "application/json" : "text/csv; charset=utf-8");
    return c.body(exportModel(model, format));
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
