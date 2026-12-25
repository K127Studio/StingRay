import { addToReply } from "../requestinfo.js";
import { AppRejection, AppStop, type AppContext, type AppServices } from "./services.js";

type Data = Record<string, any>;

/** What run() can return, alone or in a list. Stingray does them in order, with the app's permissions. */
export type AppAction =
  /** before* events: change the data being saved. Translations go in data._translations. */
  | { type: "set"; data: Data }
  /** before* events: refuse the operation. After: fail without trying again. */
  | { type: "reject"; message: string }
  | { type: "log"; message: string }
  /** beforeCreate, beforeUpdate: adds data to the answer of the API, without saving it: { data: {…}, apps: { "<app id>": data } }. Started by an extension: its answer. */
  | { type: "respond"; data: Data }
  /** An HTTP call whose answer does not matter. When it does, use ctx.services.fetch. */
  | { type: "request"; url: string; method?: string; headers?: Record<string, string>; json?: unknown; body?: string }
  | { type: "graphql"; url: string; query: string; variables?: Data; headers?: Record<string, string> }
  /** Without model and id: the record of this event. */
  | { type: "update"; model?: string; id?: string | number; data: Data }
  | { type: "create"; model?: string; data: Data }
  | { type: "delete"; model?: string; id?: string | number }
  | { type: "publish"; model?: string; id?: string | number }
  | { type: "email"; to: string; subject: string; body: string; html?: string; replyTo?: string }
  /** Save values in the app's own settings. */
  | { type: "settings"; values: Data };

export type AppResult = AppAction | AppAction[] | void | null;

async function request(services: AppServices, a: { url: string; method?: string; headers?: Record<string, string>; json?: unknown; body?: string }) {
  const json = a.json !== undefined;
  const res = await services.fetch(a.url, {
    method: a.method ?? "POST",
    headers: { ...(json ? { "content-type": "application/json" } : {}), ...a.headers },
    body: json ? JSON.stringify(a.json) : a.body,
  });
  const text = await res.text();
  if (res.ok) return text;
  const message = `${new URL(a.url).hostname} answered ${res.status}: ${text.slice(0, 300)}`;
  // Busy or broken for now: worth another try. A refused request is not.
  throw res.status === 429 || res.status >= 500 ? new Error(message) : new AppStop(message);
}

/** Does what the app returned; gives back the data to merge into the record being saved, if any. */
export async function perform(result: unknown, ctx: AppContext): Promise<Data[]> {
  const { event, services, signal, model } = ctx;
  const saving = event === "beforeCreate" || event === "beforeUpdate";
  const changes: Data[] = [];
  const target = (a: { model?: string; id?: string | number }, verb: string): [string, string | number] => {
    if (a.id !== undefined) return [a.model ?? model.name, a.id];
    if (a.model && a.model !== model.name) throw new AppStop(`"${verb}" on ${a.model} needs an id`);
    if (event.startsWith("before") || event === "afterDelete") throw new AppStop(saving ? `Use "set" to change the record being saved` : `"${verb}" needs an id in ${event}`);
    return [model.name, ctx.id!];
  };
  for (const a of (result === undefined || result === null ? [] : Array.isArray(result) ? result : [result]) as AppAction[]) {
    if (!a) continue;
    // Out of time: the run already counts as failed.
    signal.throwIfAborted();
    switch (a.type) {
      case "set":
        if (!saving) throw new AppStop(`"set" works only in beforeCreate and beforeUpdate: use "update"`);
        changes.push(a.data ?? {});
        break;
      case "reject":
        throw new AppRejection(a.message);
      case "respond":
        if (!saving && event !== "manual") throw new AppStop(`"respond" works only in beforeCreate and beforeUpdate: later, the answer has been sent already`);
        addToReply(ctx.app.id, a.data ?? {});
        break;
      case "log":
        ctx.log(a.message);
        break;
      case "request":
        await request(services, a);
        break;
      case "graphql": {
        const text = await request(services, { url: a.url, headers: a.headers, json: { query: a.query, variables: a.variables } });
        let errors: any;
        try {
          errors = JSON.parse(text).errors;
        } catch {
          throw new AppStop(`${new URL(a.url).hostname} did not answer with JSON`);
        }
        if (errors?.length) throw new AppStop(`GraphQL: ${errors[0]?.message ?? "error"}`);
        break;
      }
      case "update":
        await services.records.update(...target(a, "update"), a.data);
        break;
      case "create":
        await services.records.create(a.model ?? model.name, a.data);
        break;
      case "delete":
        await services.records.delete(...target(a, "delete"));
        break;
      case "publish":
        await services.records.publish(...target(a, "publish"));
        break;
      case "email": {
        const { type: _, ...message } = a;
        await services.email.send(message);
        break;
      }
      case "settings":
        await services.settings.save(a.values);
        break;
      default:
        throw new AppStop(`run() returned something that is not an action: ${JSON.stringify(a)?.slice(0, 100)}`);
    }
  }
  return changes;
}
