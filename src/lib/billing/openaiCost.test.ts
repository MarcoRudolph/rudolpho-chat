import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateMessageCostMicros, estimateMessageCostMicros } from './openaiCost';
import { creditsFromCostMicros } from './plans';

test('estimateMessageCostMicros uses configured env pricing', () => {
  process.env.OPENAI_COST_INPUT_PER_1M_USD = '10';
  process.env.OPENAI_COST_OUTPUT_PER_1M_USD = '20';
  process.env.OPENAI_USD_TO_EUR = '1';
  process.env.OPENAI_ESTIMATED_PROMPT_TOKENS = '1000';
  process.env.OPENAI_ESTIMATED_COMPLETION_TOKENS = '500';

  // (1000/1e6*10 + 500/1e6*20) = 0.02 EUR
  assert.equal(estimateMessageCostMicros(), 20_000);
});

test('calculateMessageCostMicros calculates actual usage cost', () => {
  process.env.OPENAI_COST_INPUT_PER_1M_USD = '10';
  process.env.OPENAI_COST_OUTPUT_PER_1M_USD = '30';
  process.env.OPENAI_USD_TO_EUR = '1';

  // input 2000 => 0.02, output 1000 => 0.03, total 0.05 EUR
  assert.equal(
    calculateMessageCostMicros({
      promptTokens: 2000,
      completionTokens: 1000,
    }),
    50_000
  );
});

// The model (OPENAI_MODEL) and the two rates are one configuration set: cost follows the
// rates, never the model name. The rates below are fixtures, not real provider prices.
test('billing follows the configured rates, and a rollback restores the original amount', () => {
  const usage = { promptTokens: 1_200, completionTokens: 250 };
  const bill = (rates: { input?: string; output?: string }) => {
    if (rates.input === undefined) delete process.env.OPENAI_COST_INPUT_PER_1M_USD;
    else process.env.OPENAI_COST_INPUT_PER_1M_USD = rates.input;
    if (rates.output === undefined) delete process.env.OPENAI_COST_OUTPUT_PER_1M_USD;
    else process.env.OPENAI_COST_OUTPUT_PER_1M_USD = rates.output;
    process.env.OPENAI_USD_TO_EUR = '1';
    const costMicros = calculateMessageCostMicros(usage);
    return { costMicros, credits: creditsFromCostMicros(costMicros) };
  };
  const configA = { input: '0.15', output: '0.60' };
  const configB = { input: '1', output: '5' };

  // A: 1200/1e6*0.15 + 250/1e6*0.60 = 0.00033 EUR -> 330 micros -> 1 credit
  assert.deepEqual(bill(configA), { costMicros: 330, credits: 1 });
  // B: 1200/1e6*1 + 250/1e6*5 = 0.00245 EUR -> 2450 micros -> 3 credits
  assert.deepEqual(bill(configB), { costMicros: 2_450, credits: 3 });
  // Rolling back the model alone would keep billing at B; restoring the rates restores A.
  assert.deepEqual(bill(configA), { costMicros: 330, credits: 1 });
  // Unset rates bill nothing at all, whatever the token count.
  assert.deepEqual(bill({}), { costMicros: 0, credits: 0 });
});
