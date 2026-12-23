import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { DEFAULT_OPENAI_CHAT_MODEL } from '@/lib/persona/openaiModel';
import { calculateMessageCostMicros, estimateMessageCostMicros, requireModelPrice } from './openaiCost';
import { creditsFromCostMicros, TYPICAL_REPLY_CREDITS } from './plans';

const MODEL = DEFAULT_OPENAI_CHAT_MODEL;
const usage = { promptTokens: 1_200, completionTokens: 250 };

function setRates(input?: string, output?: string) {
  if (input === undefined) delete process.env.OPENAI_COST_INPUT_PER_1M_USD;
  else process.env.OPENAI_COST_INPUT_PER_1M_USD = input;
  if (output === undefined) delete process.env.OPENAI_COST_OUTPUT_PER_1M_USD;
  else process.env.OPENAI_COST_OUTPUT_PER_1M_USD = output;
}

beforeEach(() => {
  setRates();
  process.env.OPENAI_USD_TO_EUR = '1';
  delete process.env.OPENAI_ESTIMATED_PROMPT_TOKENS;
  delete process.env.OPENAI_ESTIMATED_COMPLETION_TOKENS;
});

test('without env rates the price in code applies, so usage is never free', () => {
  assert.deepEqual(requireModelPrice('gpt-5.6-terra'), { inputPer1MUsd: 2, outputPer1MUsd: 12 });
  // 1200/1e6*2 + 250/1e6*12 = 0.0054 EUR
  assert.equal(calculateMessageCostMicros(usage, 'gpt-5.6-terra'), 5_400);
  assert.equal(creditsFromCostMicros(5_400), 6);
});

test('the price in code follows the model', () => {
  assert.equal(calculateMessageCostMicros(usage, 'gpt-4o-mini'), 330);
  assert.equal(calculateMessageCostMicros(usage, 'gpt-4.1-mini'), 880);
});

test('a complete pair of env rates overrides the price in code', () => {
  setRates('10', '30');
  assert.equal(calculateMessageCostMicros({ promptTokens: 2_000, completionTokens: 1_000 }, MODEL), 50_000);
});

test('an incomplete, zero or invalid env override falls back to the price in code', () => {
  const pairs: Array<[string | undefined, string | undefined]> = [
    ['10', undefined],
    [undefined, '30'],
    ['0', '0'],
    ['10', '0'],
    ['-1', '30'],
    ['abc', '30'],
    ['', ''],
  ];
  for (const [input, output] of pairs) {
    setRates(input, output);
    assert.equal(calculateMessageCostMicros(usage, 'gpt-5.6-terra'), 5_400, `${input}/${output}`);
  }
});

test('a model without a price is refused unless the env gives one', () => {
  for (const name of ['gpt-6-example', 'toString']) {
    setRates();
    assert.throws(() => requireModelPrice(name), /openai_model_price_missing/, name);
    assert.throws(() => calculateMessageCostMicros(usage, name), /openai_model_price_missing/, name);
    setRates('1', '5');
    assert.equal(calculateMessageCostMicros(usage, name), 2_450, name);
  }
});

test('an unusable exchange rate falls back to the default instead of making usage free', () => {
  process.env.OPENAI_USD_TO_EUR = '0';
  assert.equal(calculateMessageCostMicros(usage, 'gpt-5.6-terra'), 4_968);
});

test('estimateMessageCostMicros uses the estimated token counts', () => {
  setRates('10', '20');
  process.env.OPENAI_ESTIMATED_PROMPT_TOKENS = '1000';
  process.env.OPENAI_ESTIMATED_COMPLETION_TOKENS = '500';
  assert.equal(estimateMessageCostMicros(MODEL), 20_000);
});

test('the pricing page estimate matches the cost of a typical reply on the default model', () => {
  delete process.env.OPENAI_USD_TO_EUR;
  assert.equal(creditsFromCostMicros(estimateMessageCostMicros(MODEL)), TYPICAL_REPLY_CREDITS);
});
