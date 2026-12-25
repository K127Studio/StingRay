import type { MiddlewareHandler } from "hono";
import { hasPanel, isAdmin, keyMayMedia, panelLevel, type Operation, type Section } from "../core/permissions.js";
import { HttpError } from "../core/types.js";
import type { AppEnv } from "./env.js";

/**
 * Which part of the panel each /system route belongs to. Reading needs the "read" level of the
 * section (one of them, when several are listed), changing needs "write". "any" is open to whoever
 * can enter the panel. A route missing here is for admins only.
 */
type Rule = { path: RegExp; sections: Section[] | "any"; method?: string; level?: "read" | "write" };

const RULES: Rule[] = [
  { path: /^overview$/, sections: "any", method: "GET" },
  // The models draw every page of the panel; the public API document describes them too.
  { path: /^(models|components)(\/|$)/, sections: "any", method: "GET" },
  { path: /^graphql\/sdl$/, sections: "any", method: "GET" },
  { path: /^(models|components|tables|introspect|migrations|schema|hooks|sdk)(\/|$)/, sections: ["schema"] },
  // The schema page lists roles too (who may publish).
  { path: /^roles$/, sections: ["users", "schema"], method: "GET" },
  { path: /^(roles|users)(\/|$)/, sections: ["users"] },
  { path: /^api-keys(\/|$)/, sections: ["apiKeys"] },
  { path: /^deliveries$/, sections: ["webhooks"], method: "POST", level: "read" },
  { path: /^(webhooks|deliveries)(\/|$)/, sections: ["webhooks"] },
  { path: /^preview\//, sections: ["content"], method: "POST", level: "read" },
  { path: /^(revisions|trash|translations|locks|comments|review|data)(\/|$)/, sections: ["content"] },
  // A backup holds everything, password hashes included.
  { path: /^backups\/[^/]+\/download$/, sections: ["backups"], method: "GET", level: "write" },
  { path: /^backups(\/|$)/, sections: ["backups"] },
  { path: /^apps(\/|$)/, sections: ["apps"] },
  { path: /^automations(\/|$)/, sections: ["automations"] },
  { path: /^media(\/|$)/, sections: ["media"] },
  { path: /^(settings|security|appearance|email|ai|database|cache)(\/|$)/, sections: ["settings"] },
];

const LABEL: Record<Section, string> = {
  content: "content",
  media: "media",
  schema: "the schema",
  apiKeys: "API keys",
  webhooks: "webhooks",
  automations: "automations",
  apps: "apps",
  users: "roles and users",
  settings: "settings",
  backups: "backups",
};

export const panelAccess: MiddlewareHandler<AppEnv> = async (c, next) => {
  const ctx = c.get("ctx");
  if (ctx.kind === "public") throw new HttpError(401, "Sign in to the panel first");
  if (!isAdmin(ctx)) {
    if (!hasPanel(ctx)) throw new HttpError(403, "This account cannot use the panel");
    const path = c.req.path.replace(/^\/system\/?/, "");
    const rule = RULES.find((r) => r.path.test(path) && (!r.method || r.method === c.req.method));
    if (!rule) throw new HttpError(403, "Admin access required");
    if (rule.sections !== "any") {
      const need = rule.level ?? (c.req.method === "GET" ? "read" : "write");
      const levels = rule.sections.map((s) => panelLevel(ctx, s));
      const label = LABEL[rule.sections[0]];
      if (levels.every((l) => l === "none")) throw new HttpError(403, `Your role has no access to ${label}`);
      // "custom" content is decided model by model, in the handlers.
      if (need === "write" && !levels.some((l) => l === "write" || l === "custom")) throw new HttpError(403, `Your role can view ${label} but not change it`);
    }
  }
  await next();
};

/** The media library outside the panel: API keys with a media scope, and people with the media section. */
export const mediaAccess: MiddlewareHandler<AppEnv> = async (c, next) => {
  const ctx = c.get("ctx");
  const op: Operation = c.req.method === "GET" ? "read" : c.req.method === "DELETE" ? "delete" : c.req.method === "PATCH" || c.req.path.endsWith("/replace") ? "update" : "create";
  if (ctx.kind === "public") throw new HttpError(401, "An API key is required");
  if (ctx.kind === "apiKey" ? !keyMayMedia(ctx, op) : panelLevel(ctx, "media") !== "write" && !(op === "read" && panelLevel(ctx, "media") === "read"))
    throw new HttpError(403, `Not allowed to ${op} media`);
  await next();
};
