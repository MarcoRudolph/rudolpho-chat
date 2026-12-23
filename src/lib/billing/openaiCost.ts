import { getChatModelPrice, type ChatModelPrice } from '@/lib/persona/openaiModel';

type Usage = {
  promptTokens: number;
  completionTokens: number;
};

/** Zero counts as unset: no rate or token estimate may silently make usage free. */
function parsePositiveEnvNumber(name: string): number | null {
  const parsed = Number(process.env[name]?.trim() || Number.NaN);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Price used to bill the model: the env pair if both rates are positive, otherwise the list
 * price in code. Throws if there is neither. Call it before every provider request, so that
 * nothing is generated that cannot be billed.
 */
export function requireModelPrice(model: string): ChatModelPrice {
  const input = parsePositiveEnvNumber('OPENAI_COST_INPUT_PER_1M_USD');
  const output = parsePositiveEnvNumber('OPENAI_COST_OUTPUT_PER_1M_USD');
  if (input !== null && output !== null) return { inputPer1MUsd: input, outputPer1MUsd: output };

  const price = getChatModelPrice(model);
  if (!price) throw new Error('openai_model_price_missing');
  return price;
}

export function calculateMessageCostMicros(usage: Usage, model: string): number {
  const price = requireModelPrice(model);
  const usd =
    (usage.promptTokens / 1_000_000) * price.inputPer1MUsd +
    (usage.completionTokens / 1_000_000) * price.outputPer1MUsd;
  const eur = usd * (parsePositiveEnvNumber('OPENAI_USD_TO_EUR') ?? 0.92);
  return Math.max(0, Math.round(eur * 1_000_000));
}

export function estimateMessageCostMicros(model: string): number {
  return calculateMessageCostMicros(
    {
      promptTokens: parsePositiveEnvNumber('OPENAI_ESTIMATED_PROMPT_TOKENS') ?? 1200,
      completionTokens: parsePositiveEnvNumber('OPENAI_ESTIMATED_COMPLETION_TOKENS') ?? 250,
    },
    model
  );
}
