// The AI of Settings → AI: one provider for extensions and apps, a second one when it fails, and what was used.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { askProvider, translateWith } from "../src/core/ai/providers.js";
import { AiError } from "../src/core/ai/types.js";
import { RUN_ENDPOINT, startServer, startSite, type Received } from "./harness.js";

const TOKENS = { prompt_tokens: 10, completion_tokens: 5 };
let answer: (request: Received) => [number, unknown];
/** Speaks the OpenAI chat format; "translates" by putting [it] in front. */
const chat = (r: Received): [number, unknown] => {
  const system = r.body.messages[0].content as string;
  const user = r.body.messages[1].content as string;
  const to = /to (\w+) \((\w+)\)/.exec(system)?.[2];
  const content = to ? JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(user)).map(([k, v]) => [k, `[${to}] ${v}`]))) : r.body.response_format ? JSON.stringify({ title: "A title", text: `about ${user}` }) : `about ${user}`;
  return [200, { choices: [{ finish_reason: "stop", message: { content } }], usage: TOKENS }];
};

const APP = { id: "writer", name: "Writer", version: "1.0.0", summary: "Test app", events: ["afterCreate"], permissions: { ai: true }, options: [] };
const CODE = `export default { run: async ({ services }) => ({ type: "respond", data: await services.ai.generate({ instructions: "Write", input: "beer" }) }) };`;

let server: Awaited<ReturnType<typeof startServer>>;
let site: Awaited<ReturnType<typeof startSite>>;
const ok: typeof server.ok = (...args) => server.ok(...args);
const run: typeof server.run = (...args) => server.run(...args);
const failure = async (name: string, ...args: unknown[]) => (await server.call("POST", "/custom/run", { name, args })).json.error as string;

before(async () => {
  answer = chat;
  site = await startSite((r) => answer(r));
  server = await startServer("ai", {
    "endpoints/test.mjs": RUN_ENDPOINT,
    "apps/writer/app.json": JSON.stringify(APP),
    "apps/writer/index.mjs": CODE,
    "apps/greedy/app.json": JSON.stringify({ ...APP, id: "greedy", permissions: {} }),
    "apps/greedy/index.mjs": CODE,
  });
  await ok("PUT", "/system/models/notes", { model: { name: "notes", fields: [{ name: "title", type: "string" }], relations: [] } });
});
after(async () => {
  site?.close();
  await server?.stop();
});

test("off until it is set up, and says what is missing", async () => {
  assert.match(await failure("ai.generate", { instructions: "x", input: "y" }), /switched off/i);
  await ok("PUT", "/system/ai", { enabled: true, provider: "gemini" });
  const { config, providers } = await ok("GET", "/system/ai");
  assert.deepEqual([config.enabled, config.provider, config.fallback], [true, "gemini", "none"]);
  assert.match(config.problems[0], /API key/);
  assert.deepEqual(providers.map((p: any) => [p.id, p.can]), [["gemini", ["generate", "translate"]], ["openai", ["generate", "translate"]], ["cloudflare", ["generate", "translate"]], ["googleTranslate", ["translate"]]]);
  assert.equal((await server.call("PUT", "/system/ai", { provider: "nope" })).status, 400);
});

test("writes a text, or several named ones, with the key kept secret", async () => {
  await ok("PUT", "/system/ai", { provider: "openai", providers: { openai: { baseUrl: `${site.url}/v1`, model: "small" } }, secrets: { openai: { apiKey: { action: "replace", value: "sk-secret" } } } });
  assert.deepEqual(await run("ai.generate", { instructions: "Write", input: "beer" }), { text: "about beer", provider: "openai", model: "small" });
  const last = site.received.at(-1)!;
  assert.deepEqual([last.path, last.headers.authorization, last.body.model], ["/v1/chat/completions", "Bearer sk-secret", "small"]);
  assert.deepEqual((await run("ai.generate", { instructions: "Write", input: { name: "IPA" }, keys: ["title", "text"], temperature: 1.5 })).values, { title: "A title", text: 'about {"name":"IPA"}' });
  assert.equal(site.received.at(-1)!.body.temperature, 1.5);
  const shown = JSON.stringify([await ok("GET", "/system/ai"), await run("ai.config")]);
  assert.ok(!shown.includes("sk-secret") && !shown.includes("enc:v1"));
  assert.equal((await run("ai.config")).secrets.openai.apiKey.stored, true);
});

test("translates, in parts when there is a lot", async () => {
  site.received.length = 0;
  const texts = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`t${i}`, `text ${i}`]));
  const done = await run("ai.translate", { texts: { ...texts, empty: "  " }, from: "en", to: "it", keep: ["Kampot"], about: "a brewery" });
  assert.deepEqual([done.texts.t0, done.texts.t44, done.texts.empty, done.provider], ["[it] text 0", "[it] text 44", "  ", "openai"]);
  assert.equal(site.received.length, 2);
  const system = site.received[0].body.messages[0].content;
  assert.match(system, /from English \(en\) to Italian \(it\)/);
  assert.match(system, /Kampot/);
  assert.match(system, /a brewery/);
});

test("a second try when busy, then the other provider; a refusal is said at once", async () => {
  let times = 0;
  answer = (r) => (++times === 1 ? [503, {}] : chat(r));
  assert.equal((await run("ai.generate", { instructions: "x", input: "y" })).text, "about y");
  assert.equal(times, 2);

  await ok("PUT", "/system/ai", { fallback: "cloudflare" });
  answer = () => [401, { error: { message: "bad key" } }];
  times = 0;
  assert.match(await failure("ai.generate", { instructions: "x", input: "y" }), /401|account ID/i);
  await ok("PUT", "/system/ai", { fallback: "none" });
  assert.match(await failure("ai.generate", { instructions: "x", input: "y" }), /bad key/);
  answer = chat;
});

test("a translator cannot write: the other provider does, or it is said", async () => {
  await ok("PUT", "/system/ai", { provider: "googleTranslate", fallback: "openai", secrets: { googleTranslate: { apiKey: { action: "replace", value: "g" } } } });
  assert.equal((await run("ai.generate", { instructions: "x", input: "y" })).provider, "openai");
  await ok("PUT", "/system/ai", { fallback: "none" });
  assert.match(await failure("ai.generate", { instructions: "x", input: "y" }), /only translates/);
  await ok("PUT", "/system/ai", { provider: "openai" });
});

test("the test button tries what is in the form, without saving it", async () => {
  const tried = await ok("POST", "/system/ai/test", { provider: "openai", input: { providers: { openai: { model: "other" } } } });
  assert.deepEqual([tried.provider, tried.model, tried.output], ["openai", "other", "[it] Good morning"]);
  assert.equal((await run("ai.config")).providers.openai.model, "small");
  const bad = await server.call("POST", "/system/ai/test", { provider: "gemini" });
  assert.deepEqual([bad.status, /API key/.test(bad.json.error)], [502, true]);
});

test("apps use it with a permission, and what each one used is counted", async () => {
  for (const id of ["writer", "greedy"]) {
    await ok("POST", `/system/apps/${id}/install`, { version: "1.0.0" });
    await ok("POST", `/system/apps/${id}/connections`, { model: "notes", events: [], options: {} });
  }
  const { id } = (await ok("POST", "/api/notes", { title: "x" })).data;
  assert.equal((await run("apps.run", "writer", { model: "notes", id })).text, "about beer");
  assert.match(await failure("apps.run", "greedy", { model: "notes", id }), /no permission to use the AI/);
  const usage = (await ok("GET", "/system/ai")).usage as any[];
  const mine = usage.find((u) => u.source === "writer");
  assert.deepEqual([mine.month, mine.provider, mine.requests, mine.input, mine.output], [new Date().toISOString().slice(0, 7), "openai", 1, 10, 5]);
  assert.ok(usage.some((u) => u.source === "extension"));
});

/* The providers whose address is fixed, with a fetch of our own. */
async function withFetch<T>(reply: (url: string, init: any) => [number, unknown], job: () => Promise<T>) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    const [status, body] = reply(String(url), { ...init, json: JSON.parse(init.body) });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  try {
    return await job();
  } finally {
    globalThis.fetch = real;
  }
}
const signal = new AbortController().signal;

test("Gemini: a JSON answer by name, tokens, and temperature only for the models that have it", async () => {
  const sent: any[] = [];
  const reply = (url: string, init: any): [number, unknown] => (sent.push({ url, ...init }), [200, { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "thinking", thought: true }, { text: '{"title":"T"}' }] } }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 } }]);
  const ask = (model: string) => withFetch(reply, () => askProvider("gemini", { apiKey: "k", model }, { instructions: "i", input: "x", keys: ["title"], temperature: 0.4 }, signal));
  assert.deepEqual(await ask("gemini-3.1-flash-lite"), { values: { title: "T" }, tokens: { input: 7, output: 2 } });
  assert.match(sent[0].url, /models\/gemini-3\.1-flash-lite:generateContent$/);
  assert.deepEqual([sent[0].headers["x-goog-api-key"], sent[0].json.generationConfig.temperature], ["k", 0.4]);
  await ask("gemini-3.5-flash");
  assert.equal(sent[1].json.generationConfig.temperature, undefined);
});

test("answers that are cut, blocked or not JSON are errors", async () => {
  const gemini = (body: unknown, status = 200) => withFetch(() => [status, body], () => askProvider("gemini", { apiKey: "k", model: "m" }, { instructions: "i", input: "x", keys: ["title"] }, signal));
  const is = (retry: boolean) => (e: unknown) => e instanceof AiError && e.retry === retry;
  await assert.rejects(gemini({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: '{"title":"T"}' }] } }] }), is(true));
  await assert.rejects(gemini({ promptFeedback: { blockReason: "SAFETY" } }), is(false));
  await assert.rejects(gemini({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "sorry" }] } }] }), is(true));
  await assert.rejects(gemini({ error: { message: "slow down" } }, 429), is(true));
  await assert.rejects(gemini({ error: { message: "no such model" } }, 404), is(false));
});

test("Google Translate leaves the names alone, also when it loses the marks", async () => {
  let calls = 0;
  const texts = { a: "Try Kampot & more", b: "Kampot pepper" };
  const reply = (_: string, { json }: any): [number, unknown] => {
    calls++;
    // The first time the second text loses its mark.
    const out = json.q.map((q: string, i: number) => (json.format === "html" ? q.replace("pepper", "pepe") : i === 1 ? "pepe" : q.replace("Try", "Prova").replace("&", "&amp;")));
    return [200, { data: { translations: out.map((translatedText: string) => ({ translatedText })) } }];
  };
  const done = await withFetch(reply, () => translateWith("googleTranslate", { apiKey: "g" }, { texts, from: "en", to: "it", keep: ["Kampot"] }, signal));
  assert.deepEqual([done.texts, calls], [{ a: "Prova Kampot & more", b: "Kampot pepe" }, 2]);
});
