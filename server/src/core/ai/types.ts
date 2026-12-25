import { HttpError } from "../types.js";

export type AiProviderId = "gemini" | "openai" | "cloudflare" | "googleTranslate";
/** Writing needs a language model; translating can also be done by a translator. */
export type AiSkill = "generate" | "translate";

export interface GenerateRequest {
  /** What to do and how. Kept apart from `input`, which is material to work on. */
  instructions: string;
  /** Text, or an object sent as JSON. */
  input: unknown;
  /** Ask for several named texts instead of one: ["title", "text"]. */
  keys?: string[];
  /** 0 to 2; models that do not have it ignore it. */
  temperature?: number;
}
export interface TranslateRequest {
  /** By any key: the answer has the same ones. */
  texts: Record<string, string>;
  /** Language codes such as en, it, pt-BR. */
  from: string;
  to: string;
  /** Names that stay as they are written. */
  keep?: string[];
  /** What the texts are about and how they should sound. Translators that are not language models ignore it. */
  about?: string;
}
export interface Tokens {
  input: number;
  output: number;
}

/** Over HTTP it is a 502: the other company's fault, or its settings. */
export class AiError extends HttpError {
  constructor(
    message: string,
    /** Worth another try later: busy, broken or out of quota for now. */
    readonly retry = false,
    /** What the provider answered. */
    readonly answered?: number,
  ) {
    super(502, message);
  }
}
