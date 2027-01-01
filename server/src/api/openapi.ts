import { listComponents, listModels } from "../core/registry.js";
import type { FieldDef, ModelDef } from "../core/types.js";
import { config } from "../config.js";

function fieldSchema(f: FieldDef): Record<string, unknown> {
  const base = (() => {
    switch (f.type) {
      case "integer":
      case "media":
        return { type: "integer" };
      case "float":
        return { type: "number" };
      case "boolean":
        return { type: "boolean" };
      case "datetime":
        return { type: "string", format: "date-time" };
      case "date":
        return { type: "string", format: "date" };
      case "uuid":
        return { type: "string", format: "uuid" };
      case "enum":
        return { type: "string", enum: f.enumValues };
      case "json":
      case "virtual":
        return {};
      case "richtext":
        return { type: "object", description: "Rich text document (ProseMirror JSON: { type: 'doc', content: [...] }). Ask richText: 'html' for HTML." };
      case "password":
        return { type: "string", format: "password", minLength: 8, writeOnly: true };
      case "component":
        return f.repeatable ? { type: "array", items: { $ref: `#/components/schemas/component_${f.component}` } } : { $ref: `#/components/schemas/component_${f.component}` };
      default:
        return { type: "string" };
    }
  })();
  return { ...base, ...(f.description ? { description: f.description } : {}), ...(f.type === "virtual" ? { readOnly: true } : {}) };
}

function modelSchema(m: ModelDef, mode: "read" | "write") {
  const props: Record<string, unknown> = {};
  const required: string[] = [];
  if (mode === "read") props[m.primaryKey] = { type: m.primaryKeyType === "TEXT" ? "string" : "integer" };
  for (const f of m.fields) {
    if (f.type === (mode === "write" ? "virtual" : "password")) continue;
    props[f.name] = fieldSchema(f);
    if (f.required && mode === "write" && (f.default === undefined || f.default === "")) required.push(f.name);
  }
  for (const r of m.relations) {
    if (r.type === "belongsTo") props[r.foreignKey!] = { type: "integer", description: `→ ${r.target}` };
    if (r.type === "manyToMany" && mode === "write") props[r.name] = { type: "array", items: { type: "integer" }, description: `ids of ${r.target}` };
    if (r.type === "morphTo") props[r.name] = mode === "write" ? { type: "object", properties: { type: { enum: r.morphTypes }, id: {} } } : {};
    if (mode === "read" && r.type !== "morphTo") {
      const ref = { $ref: `#/components/schemas/${r.target}` };
      props[r.name] = { ...(r.type === "hasMany" || r.type === "manyToMany" ? { type: "array", items: ref } : ref), description: `Present only when requested in include` };
    }
  }
  if (mode === "read" && m.timestamps) Object.assign(props, { created_at: { type: "string", format: "date-time" }, updated_at: { type: "string", format: "date-time" } });
  if (mode === "write" && m.i18n.enabled) props._translations = { type: "object", additionalProperties: { type: "object" }, description: "Per-locale values of translatable fields" };
  return { type: "object", properties: props, ...(required.length ? { required } : {}) };
}

const queryPayloadSchema = {
  type: "object",
  description: "Structured query: no URL parameters. Operators: _eq _neq _gt _gte _lt _lte _in _nin _contains _ncontains _startsWith _endsWith _like _null _between, combinators _and _or _not, relation filters (EXISTS) with optional _some/_none.",
  properties: {
    where: { type: "object", example: { status: { _eq: "published" }, _or: [{ views: { _gte: 100 } }, { featured: true }] } },
    select: { type: "array", items: { type: "string" } },
    orderBy: { oneOf: [{ type: "object" }, { type: "array", items: { type: "object" } }], example: [{ created_at: "desc" }] },
    include: { type: "object", example: { author: true, tags: { select: ["name"] } } },
    limit: { type: "integer", minimum: 1, description: "Defaults and ceiling cascade: model pagination → global settings (built-in 25 / 500). meta.pagination reports what was applied." },
    offset: { type: "integer", description: "Not allowed on models whose pagination mode is 'cursor'" },
    cursor: { type: ["string", "null"], description: "Pass null to start cursor pagination; then the returned nextCursor. Not allowed on models whose mode is 'offset'" },
    count: { type: "boolean", description: "Request meta.total on models that count 'onRequest'" },
    locale: { type: "string" },
    facets: { type: "array", items: { type: "string" }, description: "Fields, belongsTo and manyToMany relations to count by: meta.facets says how many of the records found have each value" },
    search: { type: "string", description: "Full-text search on models with search on: every word must appear, as a prefix. Without orderBy, best matches first." },
    richText: { type: "string", enum: ["json", "html"], description: "Rich text fields as JSON documents (default) or sanitized HTML" },
  },
};

export function buildOpenApi() {
  const models = listModels();
  const schemas: Record<string, unknown> = { QueryPayload: queryPayloadSchema, Error: { type: "object", properties: { error: { type: "string" }, details: {} } } };
  for (const c of listComponents()) schemas[`component_${c.name}`] = { type: "object", properties: Object.fromEntries(c.fields.map((f) => [f.name, fieldSchema(f)])) };
  const paths: Record<string, unknown> = {};
  const err = { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } };
  const json = (schema: unknown) => ({ "application/json": { schema } });

  for (const m of models) {
    schemas[m.name] = modelSchema(m, "read");
    schemas[`${m.name}_input`] = modelSchema(m, "write");
    const ref = { $ref: `#/components/schemas/${m.name}` };
    const inputRef = { $ref: `#/components/schemas/${m.name}_input` };
    const idParam = [{ name: "id", in: "path", required: true, schema: { type: m.primaryKeyType === "TEXT" ? "string" : "integer" } }];
    const tag = [m.name];
    paths[`/api/${m.name}/query`] = {
      post: {
        tags: tag,
        summary: `Query ${m.name}`,
        operationId: `query_${m.name}`,
        requestBody: { content: json({ $ref: "#/components/schemas/QueryPayload" }) },
        responses: {
          200: { description: "Rows and pagination", content: json({ type: "object", properties: { data: { type: "array", items: ref }, meta: { type: "object" } } }) },
          400: err,
          403: err,
        },
      },
    };
    paths[`/api/${m.name}`] = {
      post: { tags: tag, summary: `Create ${m.name}`, operationId: `create_${m.name}`, requestBody: { required: true, content: json(inputRef) }, responses: { 201: { description: "Created", content: json({ type: "object", properties: { data: ref } }) }, 400: err } },
    };
    paths[`/api/${m.name}/{id}`] = {
      get: { tags: tag, summary: `Get one ${m.name}`, operationId: `get_${m.name}`, parameters: [...idParam, { name: "locale", in: "query", schema: { type: "string" } }, { name: "richText", in: "query", schema: { type: "string", enum: ["json", "html"] } }], responses: { 200: { description: "Record", content: json({ type: "object", properties: { data: ref } }) }, 404: err } },
      patch: { tags: tag, summary: `Update ${m.name}`, operationId: `update_${m.name}`, parameters: idParam, requestBody: { required: true, content: json(inputRef) }, responses: { 200: { description: "Updated", content: json({ type: "object", properties: { data: ref } }) }, 404: err } },
      delete: { tags: tag, summary: `Delete ${m.name}${m.softDelete ? " (soft)" : ""}`, operationId: `delete_${m.name}`, parameters: idParam, responses: { 200: { description: "Deleted" }, 404: err } },
    };
    paths[`/api/${m.name}/bulkCreate`] = { post: { tags: tag, summary: "Transactional bulk create", operationId: `bulkCreate_${m.name}`, requestBody: { content: json({ type: "object", properties: { items: { type: "array", items: inputRef } } }) }, responses: { 200: { description: "Created rows" } } } };
    paths[`/api/${m.name}/bulkUpdate`] = { post: { tags: tag, summary: "Transactional bulk update", operationId: `bulkUpdate_${m.name}`, requestBody: { content: json({ type: "object", properties: { where: { type: "object" }, ids: { type: "array" }, data: inputRef, items: { type: "array" } } }) }, responses: { 200: { description: "Updated rows" } } } };
    paths[`/api/${m.name}/bulkDelete`] = { post: { tags: tag, summary: "Transactional bulk delete", operationId: `bulkDelete_${m.name}`, requestBody: { content: json({ type: "object", properties: { where: { type: "object" }, ids: { type: "array" } } }) }, responses: { 200: { description: "Deleted count" } } } };

    const one = (description: string) => ({ 200: { description, content: json({ type: "object", properties: { data: ref } }) }, 400: err, 403: err, 404: err, 423: { description: "Another user is editing the record (admin lock)" } });
    const passwords = m.fields.filter((f) => f.type === "password").map((f) => f.name);
    if (passwords.length)
      paths[`/api/${m.name}/verify`] = {
        post: {
          tags: tag,
          summary: "Check a password",
          description: "For the login of your site. Answers 401 both for an unknown record and a wrong password; after 10 wrong tries on a record, 429 for up to 15 minutes. Needs an API key that can read the model.",
          operationId: `verify_${m.name}`,
          requestBody: { required: true, content: json({ type: "object", required: ["where", "password"], properties: { where: { type: "object", description: "Finds one record, by a unique field" }, password: { type: "string" }, field: { type: "string", enum: passwords, description: "Needed only with more than one password field" } } }) },
          responses: { ...one("The record"), 401: err, 429: err },
        },
      };
    if (m.singleton) {
      paths[`/api/${m.name}/single`] = {
        get: { tags: tag, summary: `The ${m.name} record (singleton)`, operationId: `getSingle_${m.name}`, responses: { 200: { description: "The record, or data: null before it exists", content: json({ type: "object", properties: { data: { oneOf: [ref, { type: "null" }] } } }) } } },
        put: { tags: tag, summary: `Create or update the ${m.name} record`, operationId: `putSingle_${m.name}`, requestBody: { required: true, content: json(inputRef) }, responses: one("Saved") },
      };
    }
    if (m.drafts) {
      const base = `/api/${m.name}/{id}`;
      paths[`${base}/draft`] = {
        post: {
          tags: tag,
          summary: "Save changes as a draft",
          description: "On a published record the changes are kept aside (_draft) and the live version, translations included, does not change until publish. On a draft they are saved directly.",
          operationId: `saveDraft_${m.name}`,
          parameters: idParam,
          requestBody: { required: true, content: json(inputRef) },
          responses: one("Record with its pending draft"),
        },
        delete: { tags: tag, summary: "Discard the pending draft of a published record", operationId: `discardDraft_${m.name}`, parameters: idParam, responses: one("Record") },
      };
      paths[`${base}/publish`] = {
        post: {
          tags: tag,
          summary: "Publish now, or schedule",
          description: `Applies any pending draft and makes the record public. With "at" in the future the record is scheduled instead (checked every 30 seconds).${m.workflow.enabled ? ` Allowed to admins${m.workflow.publishRoles.length ? ` and ${m.workflow.publishRoles.join(", ")}` : ""}.` : ""}`,
          operationId: `publish_${m.name}`,
          parameters: idParam,
          requestBody: { content: json({ type: "object", properties: { at: { type: "string", format: "date-time", description: "Publish at this time instead of now" } } }) },
          responses: one("Published or scheduled record"),
        },
      };
      paths[`${base}/unpublish`] = { post: { tags: tag, summary: "Back to draft: hidden from the public API", operationId: `unpublish_${m.name}`, parameters: idParam, responses: one("Record") } };
      paths[`${base}/schedule`] = { delete: { tags: tag, summary: "Cancel a scheduled publication", operationId: `cancelSchedule_${m.name}`, parameters: idParam, responses: one("Record") } };
      if (m.workflow.enabled) {
        paths[`${base}/submit`] = {
          post: { tags: tag, summary: "Submit for review", operationId: `submit_${m.name}`, parameters: idParam, requestBody: { content: json({ type: "object", properties: { note: { type: "string", description: "Note for the approver, saved as a review comment" } } }) }, responses: one("Record in review") },
        };
        paths[`${base}/request-changes`] = {
          post: { tags: tag, summary: "Send back to the editor (approvers)", operationId: `requestChanges_${m.name}`, parameters: idParam, requestBody: { required: true, content: json({ type: "object", required: ["comment"], properties: { comment: { type: "string" } } }) }, responses: one("Record back in draft") },
        };
      }
      paths[`/preview/${m.name}/{id}`] = {
        get: {
          tags: tag,
          summary: "Preview a record with its pending changes",
          description: "Public, authorised by a signed token the admin creates (valid 1 hour by default). The record comes back with any pending draft merged in, plus _preview: true and _pendingChanges (whether a draft was merged).",
          operationId: `preview_${m.name}`,
          security: [],
          parameters: [
            ...idParam,
            { name: "token", in: "query", required: true, schema: { type: "string" } },
            { name: "locale", in: "query", schema: { type: "string" } },
            { name: "richText", in: "query", schema: { type: "string", enum: ["json", "html"] } },
          ],
          responses: { 200: { description: "Record", content: json({ type: "object", properties: { data: ref } }) }, 401: err, 404: err },
        },
      };
    }
  }

  const fileBody = (many: boolean) => ({ content: { "multipart/form-data": { schema: { type: "object", required: ["file"], properties: { file: many ? { type: "array", items: { type: "string", format: "binary" } } : { type: "string", format: "binary" }, ...(many ? { alt: { type: "string" }, folder: { type: "integer" } } : {}) } } } } });
  const mediaId = [{ name: "id", in: "path", required: true, schema: { type: "integer" } }];
  const mediaRef = { $ref: "#/components/schemas/Media" };
  schemas.Media = {
    type: "object",
    properties: { id: { type: "integer" }, url: { type: "string" }, original_name: { type: "string" }, mime: { type: "string" }, size: { type: "integer" }, width: { type: ["integer", "null"] }, height: { type: ["integer", "null"] }, alt: { type: ["string", "null"] }, title: { type: ["string", "null"] }, folder_id: { type: ["integer", "null"] } },
  };
  Object.assign(paths, {
    "/media": {
      get: {
        tags: ["media"],
        summary: "List the media library (key with the media read scope)",
        parameters: [{ name: "folder", in: "query", schema: { type: "string" }, description: 'Folder id, or "root" for files in no folder' }, { name: "q", in: "query", schema: { type: "string" } }],
        responses: { 200: { description: "Up to 500 files, newest first", content: json({ type: "array", items: mediaRef }) }, 403: err },
      },
      post: { tags: ["media"], summary: "Upload files", requestBody: fileBody(true), responses: { 201: { description: "The files", content: json({ type: "array", items: mediaRef }) }, 403: err, 413: err } },
    },
    "/media/{id}": {
      patch: { tags: ["media"], summary: "Change alt, title, folder or focal point", parameters: mediaId, requestBody: { content: json({ type: "object", properties: { alt: { type: "string" }, title: { type: "string" }, folderId: { type: ["integer", "null"] }, focal: { type: ["object", "null"], properties: { x: { type: "number" }, y: { type: "number" } } } } }) }, responses: { 200: { description: "File", content: json(mediaRef) }, 404: err } },
      delete: { tags: ["media"], summary: "Delete a file", parameters: mediaId, responses: { 200: { description: "Deleted" }, 404: err } },
    },
    "/media/{id}/replace": { post: { tags: ["media"], summary: "Replace the file, keeping its id", parameters: mediaId, requestBody: fileBody(false), responses: { 200: { description: "File", content: json(mediaRef) }, 404: err } } },
    "/media/{id}/{name}": {
      get: {
        tags: ["media"],
        summary: "The file itself, resized or converted on request (public)",
        security: [],
        parameters: [...mediaId, { name: "name", in: "path", required: true, schema: { type: "string" } }, ...["w", "h", "q"].map((name) => ({ name, in: "query", schema: { type: "integer" } })), { name: "fit", in: "query", schema: { type: "string", enum: ["cover", "contain", "inside", "outside", "fill"] } }, { name: "format", in: "query", schema: { type: "string", enum: ["webp", "avif", "jpeg", "png"] } }],
        responses: { 200: { description: "File" }, 404: err },
      },
    },
  });

  const authBody = json({ type: "object", properties: { email: { type: "string" }, password: { type: "string" } }, required: ["email", "password"] });
  Object.assign(paths, {
    "/auth/login": { post: { tags: ["auth"], summary: "Login", requestBody: { content: authBody }, responses: { 200: { description: "Session (access + refresh token)" } } } },
    "/auth/refresh": { post: { tags: ["auth"], summary: "Rotate refresh token", requestBody: { content: json({ type: "object", properties: { refreshToken: { type: "string" } } }) }, responses: { 200: { description: "New session" } } } },
    "/auth/logout": { post: { tags: ["auth"], summary: "Revoke the refresh token family", responses: { 200: { description: "OK" } } } },
    "/auth/me": { get: { tags: ["auth"], summary: "Current user", responses: { 200: { description: "User" } } } },
    "/auth/forgot-password": { post: { tags: ["auth"], summary: "Request a reset token", responses: { 200: { description: "OK" } } } },
    "/auth/reset-password": { post: { tags: ["auth"], summary: "Reset with token", responses: { 200: { description: "OK" } } } },
    "/graphql": { post: { tags: ["graphql"], summary: "GraphQL endpoint", requestBody: { content: json({ type: "object", properties: { query: { type: "string" }, variables: { type: "object" } } }) }, responses: { 200: { description: "GraphQL result" } } } },
    "/realtime": { get: { tags: ["realtime"], summary: "Server-Sent Events stream of create/update/delete/publish/unpublish", parameters: [{ name: "models", in: "query", schema: { type: "string" }, description: "Comma-separated model names" }, { name: "access_token", in: "query", schema: { type: "string" } }], responses: { 200: { description: "text/event-stream" } } } },
  });

  return {
    openapi: "3.1.0",
    info: { title: "Stingray API", version: "1.0.0", description: `Generated from ${models.length} data model(s). Environment: ${config.env}.` },
    servers: [{ url: config.publicUrl }],
    security: [{ bearer: [] }, { apiKey: [] }],
    tags: [...models.map((m) => ({ name: m.name, description: m.description })), { name: "media" }, { name: "auth" }, { name: "graphql" }, { name: "realtime" }],
    paths,
    components: {
      schemas,
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
        apiKey: { type: "apiKey", in: "header", name: "X-API-Key" },
      },
    },
  };
}
