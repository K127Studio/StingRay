import type { Choice } from "../fieldsettings.js";
import type { AiProviderId, AiSkill } from "./types.js";

/** The AI providers, as data: the settings form is drawn from this and the server reads the same names. */

export interface AiProvider extends Choice<AiProviderId> {
  can: AiSkill[];
}

export const AI_PROVIDERS: AiProvider[] = [
  {
    id: "gemini",
    label: "Google AI Studio (Gemini)",
    summary: "Gemini with an AI Studio key. Has a free tier with limits; on it Google may use the texts to improve its models.",
    can: ["generate", "translate"],
    fields: [
      { key: "apiKey", label: "API key", secret: true, env: "GEMINI_API_KEY", placeholder: "AIza…" },
      { key: "model", label: "Model", default: "gemini-3.5-flash-lite", hint: "Flash-Lite is the lightest, so the free quota lasts longest. gemini-3.5-flash writes better." },
    ],
  },
  {
    id: "openai",
    label: "OpenAI or a compatible server",
    summary: "OpenAI, or any server that speaks its chat format: OpenRouter, Mistral, Groq, Ollama, vLLM, your own.",
    can: ["generate", "translate"],
    fields: [
      { key: "baseUrl", label: "Address", default: "https://api.openai.com/v1", hint: "Up to /v1: /chat/completions is added." },
      { key: "model", label: "Model", placeholder: "As the server names it" },
      { key: "apiKey", label: "API key", secret: true, env: "OPENAI_API_KEY", optional: true, hint: "Empty if the server needs none." },
      { key: "timeoutSeconds", label: "Timeout (seconds)", default: "60" },
    ],
  },
  {
    id: "cloudflare",
    label: "Cloudflare Workers AI",
    summary: "Open models on Cloudflare. A daily free quota applies.",
    can: ["generate", "translate"],
    fields: [
      { key: "accountId", label: "Account ID", placeholder: "32 letters and digits" },
      { key: "apiToken", label: "API token", secret: true, env: "CLOUDFLARE_AI_API_TOKEN", hint: "With the Workers AI permission." },
      { key: "model", label: "Model", default: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
    ],
  },
  {
    id: "googleTranslate",
    label: "Google Cloud Translation",
    summary: "A translator, not a language model: it translates but cannot write. A monthly free quota of characters applies.",
    can: ["translate"],
    fields: [{ key: "apiKey", label: "API key", secret: true, env: "GOOGLE_TRANSLATE_API_KEY", placeholder: "AIza…" }],
  },
];

export const providerOf = (id: AiProviderId) => AI_PROVIDERS.find((p) => p.id === id)!;
