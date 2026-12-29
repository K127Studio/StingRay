/**
 * What extensions import from "stingray-cms". No side effects: importing it never starts the server.
 * Types-only exports must be imported with `import type` (Node strips types without a compiler).
 */
export { HttpError, SYSTEM_CTX } from "./core/types.js";
export { defineHooks } from "./core/hooks.js";
export { defineApp } from "./core/apps/services.js";
export type { AppConnectContext, AppContext, AppModule, AppServices } from "./core/apps/services.js";
export type { RequestInfo } from "./core/requestinfo.js";
export type { AppAction, AppResult } from "./core/apps/actions.js";
export type { AppEvent, AppInput, AppManifest, AppPermissions } from "./core/apps/manifest.js";
export type { ModelDef, FieldDef, IndexDef, RelationDef, RequestContext, User } from "./core/types.js";
export type { HookModule, HookEvent, HookFn, HookName } from "./core/hooks.js";
export type { AppEnv } from "./http/env.js";
export type { StingrayServices } from "./core/services.js";
export type { GenerateRequest, TranslateRequest } from "./core/ai/types.js";
export type { MediaUse } from "./core/mediausage.js";
export type { Conditions } from "./core/conditions.js";
