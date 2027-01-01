import { getAll, run } from "../../lib/db/index.js";
import { applyChoices, missingFields, openChoices, publicChoices, storedChoices, type Values } from "../fieldsettings.js";
import type { SecretInput, SecretState } from "../secret.js";
import { getSetting, setSetting } from "../system.js";
import { HttpError } from "../types.js";
import { askProvider, translateWith } from "./providers.js";
import { AI_PROVIDERS, providerOf } from "./registry.js";
import { AiError, type AiProviderId, type AiSkill, type GenerateRequest, type Tokens, type TranslateRequest } from "./types.js";

/**
 * The AI of Settings → AI: one provider, and a second one for when it fails, that extensions and apps use
 * without knowing which it is. They ask to write (generate) or to translate.
 */

const KEY = "ai";

export interface AiConfig {
  enabled: boolean;
  provider: AiProviderId;
  /** Asked when the first one fails or cannot do the job. */
  fallback: AiProviderId | "none";
  /** Secrets encrypted. */
  providers: Record<AiProviderId, Values>;
}
export type AiInput = Partial<Omit<AiConfig, "providers">> & {
  providers?: Partial<Record<AiProviderId, Values>>;
  secrets?: Partial<Record<AiProviderId, Record<string, SecretInput>>>;
};
export type PublicAiConfig = AiConfig & { secrets: Record<AiProviderId, Record<string, SecretState>>; problems: string[] };

const known = (id: unknown): id is AiProviderId => AI_PROVIDERS.some((p) => p.id === id);

function load(): AiConfig {
  const stored = getSetting<Partial<AiConfig> | undefined>(KEY);
  return {
    enabled: stored?.enabled === true,
    provider: known(stored?.provider) ? stored.provider : "gemini",
    fallback: known(stored?.fallback) ? stored.fallback : "none",
    providers: storedChoices(AI_PROVIDERS, stored?.providers),
  };
}

/** What is given over what is stored; nothing is saved. */
function merge(current: AiConfig, input: AiInput): AiConfig {
  const { enabled = current.enabled, provider = current.provider, fallback = current.fallback } = input;
  if (!known(provider)) throw new HttpError(400, "Unknown AI provider");
  if (fallback !== "none" && !known(fallback)) throw new HttpError(400, "Unknown second AI provider");
  return { enabled: enabled === true, provider, fallback: fallback === provider ? "none" : fallback, providers: applyChoices(AI_PROVIDERS, current.providers, input.providers, input.secrets) };
}

function problemsOf(config: AiConfig): string[] {
  if (!config.enabled) return ["The AI is switched off."];
  const open = openChoices(AI_PROVIDERS, config.providers);
  return [config.provider, config.fallback].filter(known).flatMap((id) => {
    const missing = missingFields(providerOf(id).fields, open[id]);
    return missing.length ? [`${providerOf(id).label}: missing ${missing.join(", ")}.`] : [];
  });
}

/** Without the secrets: of those only whether each one is stored. */
export function publicAi(): PublicAiConfig {
  const config = load();
  const { values: providers, secrets } = publicChoices(AI_PROVIDERS, config.providers);
  return { ...config, providers, secrets, problems: problemsOf(config) };
}
/** Changes what is given and leaves the rest as it is. */
export async function saveAi(input: AiInput): Promise<PublicAiConfig> {
  await setSetting(KEY, merge(load(), input ?? {}));
  return publicAi();
}

/* ----------------------------------------------------------------- asking */

const WAITS_MS = [1500, 4000];
const never = new AbortController().signal;

/** Waits, unless the caller gives up first. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done, fail) => {
    const stop = () => (clearTimeout(timer), fail(signal.reason));
    const timer = setTimeout(() => (signal.removeEventListener("abort", stop), done()), ms);
    signal.addEventListener("abort", stop, { once: true });
  });

type Done<T> = T & { provider: AiProviderId; model?: string };

/** Tries the provider, more than once if it is only busy, then the second one. */
async function withProviders<T extends object>(config: AiConfig, skill: AiSkill, source: string, signal: AbortSignal, job: (id: AiProviderId, settings: Values, count: (t: Tokens) => void) => Promise<T>): Promise<Done<T>> {
  if (!config.enabled) throw new AiError("The AI is switched off: Settings → AI");
  const chosen = [config.provider, config.fallback].filter(known);
  const able = chosen.filter((id) => providerOf(id).can.includes(skill));
  if (!able.length) throw new AiError(`${providerOf(chosen[0]).label} only translates: choose a second provider that can write, in Settings → AI`);
  const settings = openChoices(AI_PROVIDERS, config.providers);
  const failures: AiError[] = [];
  for (const id of able) {
    const { label, fields } = providerOf(id);
    const missing = missingFields(fields, settings[id]);
    if (missing.length) {
      failures.push(new AiError(`${label}: missing ${missing.join(", ")}`));
      continue;
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const done = await job(id, settings[id], (tokens) => count(id, settings[id].model ?? "", source, tokens));
        return { ...done, provider: id, ...(settings[id].model && { model: settings[id].model }) };
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (!(error instanceof AiError)) throw error;
        if (error.retry && attempt < WAITS_MS.length) {
          await pause(WAITS_MS[attempt], signal);
          continue;
        }
        failures.push(new AiError(`${label}: ${error.message}`, error.retry));
        break;
      }
    }
  }
  throw new AiError(failures.map((f) => f.message).join(" · "), failures.some((f) => f.retry));
}

const MAX_TEXTS = 40;
const MAX_CHARS = 8000;
function* parts(texts: [string, string][]) {
  let part: [string, string][] = [];
  let size = 0;
  for (const t of texts) {
    if (part.length && (part.length >= MAX_TEXTS || size + t[1].length > MAX_CHARS)) {
      yield part;
      part = [];
      size = 0;
    }
    part.push(t);
    size += t[1].length;
  }
  if (part.length) yield part;
}

async function translate(config: AiConfig, request: TranslateRequest, source: string, signal: AbortSignal) {
  // Nothing to translate in an empty text: it comes back as it is.
  const filled = Object.entries(request.texts).filter(([, text]) => text.trim());
  return await withProviders(config, "translate", source, signal, async (id, settings, count) => {
    const texts = { ...request.texts };
    for (const part of parts(filled)) {
      const done = await translateWith(id, settings, { ...request, texts: Object.fromEntries(part) }, signal);
      Object.assign(texts, done.texts);
      count(done.tokens);
    }
    return { texts };
  });
}

/** `source`: who asks, for the count of what was used: the id of an app, or "extension". */
export const createAi = (source: string, signal = never) => ({
  /** Writes a text (`text`), or the ones named in `keys` (`values`). */
  generate: ({ keys, ...request }: GenerateRequest): Promise<Done<{ text?: string; values?: Record<string, string> }>> =>
    withProviders(load(), "generate", source, signal, async (id, settings, count) => {
      const { tokens, ...answer } = await askProvider(id, settings, { ...request, ...(keys?.length && { keys }) }, signal);
      count(tokens);
      return answer;
    }),
  translate: (request: TranslateRequest): Promise<Done<{ texts: Record<string, string> }>> => translate(load(), request, source, signal),
});

/** Translates a greeting with one provider and the settings of the form, saved or not. */
export async function testAi(provider: unknown, input: AiInput = {}) {
  if (!known(provider)) throw new HttpError(400, "Pick a provider");
  const config: AiConfig = { ...merge(load(), input), enabled: true, provider, fallback: "none" };
  const started = Date.now();
  const sample = "Good morning";
  const { texts, model } = await translate(config, { texts: { sample }, from: "en", to: "it" }, "test", never);
  return { provider, model, sample, output: texts.sample, ms: Date.now() - started };
}

/* ----------------------------------------------------------------- what was used */

/** Providers do not tell a key how much of its quota is left: this counts what was asked from here. */
async function count(provider: AiProviderId, model: string, source: string, tokens: Tokens) {
  try {
    await run(
      `INSERT INTO _sr_ai_usage (month, provider, model, source, requests, input, output) VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(month, provider, model, source) DO UPDATE SET requests = _sr_ai_usage.requests + 1, input = _sr_ai_usage.input + excluded.input, output = _sr_ai_usage.output + excluded.output`,
      [new Date().toISOString().slice(0, 7), provider, model, source, tokens.input, tokens.output],
    );
  } catch (error) {
    console.warn("[stingray] AI usage not counted:", (error as Error).message);
  }
}
export const aiUsage = () => getAll<{ month: string; provider: AiProviderId; model: string; source: string; requests: number; input: number; output: number }>(`SELECT * FROM _sr_ai_usage ORDER BY month DESC, requests DESC LIMIT 200`);
