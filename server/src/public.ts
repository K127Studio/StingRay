/**
 * What extensions import from "stingray-cms". No side effects: importing it never starts the server.
 * Types-only exports must be imported with `import type` (Node strips types without a compiler).
 */
export { HttpError, SYSTEM_CTX } from "./core/types.js";
export { defineHooks } from "./core/hooks.js";
export type { ModelDef, FieldDef, RelationDef, RequestContext, User } from "./core/types.js";
export type { HookModule, HookEvent, HookFn, HookName } from "./core/hooks.js";
export type { AppEnv } from "./http/env.js";
export type { StingrayServices } from "./index.js";
