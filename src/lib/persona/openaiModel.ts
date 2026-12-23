/**
 * Single source of truth for the OpenAI chat model used by persona generation and DM
 * replies, and for the request parameters each model accepts.
 *
 * OpenAI retires models (gpt-3.5-turbo was shut down on 2026-10-23 and started returning
 * 404 model_not_found) and newer models reject parameters older ones need, so a model is
 * only usable here once its exact id has a profile that was probed against the live API.
 * A model's name or version number says nothing about which parameters it accepts.
 *
 * PRICES: every model carries its list price here, and usage is billed with it.
 * OPENAI_COST_INPUT_PER_1M_USD and OPENAI_COST_OUTPUT_PER_1M_USD override it when both are
 * positive (src/lib/billing/openaiCost.ts), regardless of the model. While they are set,
 * change or remove them together with OPENAI_MODEL.
 */
export const DEFAULT_OPENAI_CHAT_MODEL = 'gpt-5.6-terra';

type ChatModelProfile = 'reasoning_none' | 'classic';

/** USD per one million tokens. */
export type ChatModelPrice = { inputPer1MUsd: number; outputPer1MUsd: number };

/** Standard list prices from OpenAI's model pages, checked 2026-12-23. */
const CHAT_MODEL_PRICES = new Map<string, ChatModelPrice>([
  ['gpt-5.6-terra', { inputPer1MUsd: 2, outputPer1MUsd: 12 }],
  ['gpt-4o-mini', { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6 }],
  ['gpt-4.1-mini', { inputPer1MUsd: 0.4, outputPer1MUsd: 1.6 }],
]);

export function getChatModelPrice(model: string): ChatModelPrice | null {
  return CHAT_MODEL_PRICES.get(model) ?? null;
}

/** Probed 2026-12-11. Add a model only together with a verified profile and a price above. */
const CHAT_MODEL_PROFILES = new Map<string, ChatModelProfile>([
  // Rejects `max_tokens`; accepts a non-default `temperature` only with reasoning_effort 'none'.
  ['gpt-5.6-terra', 'reasoning_none'],
  ['gpt-4o-mini', 'classic'],
  ['gpt-4.1-mini', 'classic'],
]);

let warnedAboutOverride = false;

export function getOpenAiChatModel(): string {
  const override = process.env.OPENAI_MODEL?.trim();
  if (!override) return DEFAULT_OPENAI_CHAT_MODEL;
  if (CHAT_MODEL_PROFILES.has(override)) return override;
  if (!warnedAboutOverride) {
    warnedAboutOverride = true;
    console.error(
      `[openai-model] unsupported_openai_model_override: OPENAI_MODEL has no probed profile, using ${DEFAULT_OPENAI_CHAT_MODEL}`
    );
  }
  return DEFAULT_OPENAI_CHAT_MODEL;
}

export type ChatCompletionParams =
  | { max_completion_tokens: number; reasoning_effort: 'none'; temperature: number }
  | { max_tokens: number; temperature: number };

/** Body fragment (output budget + sampling) in the shape the given model accepts. */
export function buildChatCompletionParams(
  model: string,
  options: { maxOutputTokens: number; temperature: number }
): ChatCompletionParams {
  const profile = CHAT_MODEL_PROFILES.get(model);
  if (profile === 'reasoning_none') {
    return {
      max_completion_tokens: options.maxOutputTokens,
      reasoning_effort: 'none',
      temperature: options.temperature,
    };
  }
  if (profile === 'classic') {
    return { max_tokens: options.maxOutputTokens, temperature: options.temperature };
  }
  throw new Error('unsupported_openai_chat_model');
}
