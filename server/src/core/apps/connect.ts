import { createHash, randomBytes } from "node:crypto";
import { PANEL, PANEL_API, publicLink } from "../../config.js";
import { HttpError } from "../types.js";
import { findApp, loadModule } from "./catalog.js";
import { createServices } from "./services.js";
import { getInstalled, patchSettings, resolveSettings } from "./store.js";

/**
 * "Connect" button: the admin goes to the vendor's site, signs up or signs in there, and comes back
 * with something (an OAuth code, a token) that the app's connect() turns into settings to save.
 *
 *   1. start    an admin asks for the address; state is random, works once and for ten minutes
 *   2. vendor   ?state&redirect_uri&response_type=code&code_challenge (PKCE) plus connect.params
 *   3. finish   the vendor sends the browser to redirect_uri?state=…&anything=…
 */

const WAIT_MS = 10 * 60_000;
const pending = new Map<string, { app: string; verifier: string; at: number }>();
const results = new Map<string, { app: string; ok: boolean; message: string; at: number }>();
const forgetOld = () => {
  for (const map of [pending, results]) for (const [k, v] of map) if (Date.now() - v.at > WAIT_MS) map.delete(k);
};
const redirectUri = () => publicLink(`${PANEL_API}/app-connect/callback`);

export async function startConnect(id: string) {
  const { manifest } = await findApp(id);
  const { connect } = manifest;
  if (!connect) throw new HttpError(400, `${manifest.name} has nothing to connect to`);
  const { values } = resolveSettings(manifest, (await getInstalled(id)).settings);
  forgetOld();
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL(connect.url);
  for (const [key, text] of Object.entries(connect.params)) {
    const value = text.replace(/\{settings\.(\w+)\}/g, (_, k) => {
      if (values[k] === null || values[k] === "") throw new HttpError(400, `Fill in and save "${manifest.settings.find((f) => f.key === k)?.label}" first`);
      return String(values[k]);
    });
    url.searchParams.set(key, value);
  }
  url.searchParams.set("state", state);
  url.searchParams.set("redirect_uri", redirectUri());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
  url.searchParams.set("code_challenge_method", "S256");
  pending.set(state, { app: id, verifier, at: Date.now() });
  return { url: url.href };
}

/** Where to send the browser after the vendor's answer. The outcome is kept here, not in the address. */
export async function finishConnect(query: Record<string, string>): Promise<string> {
  forgetOld();
  const { state, ...params } = query;
  const started = pending.get(state ?? "");
  if (!started) throw new HttpError(400, "This connection has expired or was already used. Go back to the app and connect again");
  pending.delete(state);
  const { app: id } = started;
  let secrets: string[] = [];
  let result: { ok: boolean; message: string };
  try {
    if (params.error) throw new Error(params.error_description || params.error);
    const entry = await findApp(id);
    const installed = await getInstalled(id);
    const settings = resolveSettings(entry.manifest, installed.settings);
    secrets = settings.secrets;
    const signal = AbortSignal.timeout(30_000);
    const { connect } = await loadModule(entry);
    const saved = await connect!({ params, redirectUri: redirectUri(), codeVerifier: started.verifier, settings: settings.values, signal, services: createServices(id, installed.granted, signal, settings.values, secrets) });
    if (!saved || typeof saved !== "object" || !Object.keys(saved).length) throw new Error("The app got nothing to save");
    await patchSettings(id, saved, entry.manifest.connect!.saves);
    result = { ok: true, message: `${entry.manifest.name} is connected` };
  } catch (error) {
    const text = [...secrets, ...Object.values(params).filter((v) => v.length >= 8)].reduce((t, s) => t.replaceAll(s, "•••"), (error as Error).message);
    result = { ok: false, message: params.error ? `The other site refused: ${(error as Error).message.slice(0, 300)}` : `Not connected: ${text.slice(0, 300)}` };
  }
  const key = randomBytes(16).toString("base64url");
  results.set(key, { app: id, at: Date.now(), ...result });
  return `${PANEL}/apps/${encodeURIComponent(id)}?connect=${key}`;
}

export function connectResult(id: string, key: string) {
  const result = results.get(key);
  if (!result || result.app !== id) throw new HttpError(404, "Not found");
  results.delete(key);
  return { ok: result.ok, message: result.message };
}

export async function disconnect(id: string) {
  const { connect } = (await findApp(id)).manifest;
  if (connect) await patchSettings(id, Object.fromEntries(connect.saves.map((k) => [k, null])));
}
