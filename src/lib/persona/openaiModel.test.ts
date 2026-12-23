import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_OPENAI_CHAT_MODEL,
  buildChatCompletionParams,
  getChatModelPrice,
  getOpenAiChatModel,
} from './openaiModel';

const budget = { maxOutputTokens: 123, temperature: 0.7 };

test('default chat model is gpt-5.6-terra', () => {
  delete process.env.OPENAI_MODEL;
  assert.equal(DEFAULT_OPENAI_CHAT_MODEL, 'gpt-5.6-terra');
  assert.equal(getOpenAiChatModel(), 'gpt-5.6-terra');
});

test('OPENAI_MODEL may select a probed model; blank values fall back', () => {
  process.env.OPENAI_MODEL = ' gpt-4.1-mini ';
  assert.equal(getOpenAiChatModel(), 'gpt-4.1-mini');
  process.env.OPENAI_MODEL = 'gpt-4o-mini';
  assert.equal(getOpenAiChatModel(), 'gpt-4o-mini');
  process.env.OPENAI_MODEL = '   ';
  assert.equal(getOpenAiChatModel(), DEFAULT_OPENAI_CHAT_MODEL);
  delete process.env.OPENAI_MODEL;
});

test('an unprobed OPENAI_MODEL override is ignored, whatever its version number', () => {
  for (const name of ['gpt-6-example', 'gpt-5.6-terra-2', 'gpt-3.5-turbo', 'toString']) {
    process.env.OPENAI_MODEL = name;
    assert.equal(getOpenAiChatModel(), DEFAULT_OPENAI_CHAT_MODEL, name);
  }
  delete process.env.OPENAI_MODEL;
});

test('request parameters follow the probed profile of each exact model id', () => {
  assert.deepEqual(buildChatCompletionParams('gpt-5.6-terra', budget), {
    max_completion_tokens: 123,
    reasoning_effort: 'none',
    temperature: 0.7,
  });
  for (const classic of ['gpt-4o-mini', 'gpt-4.1-mini']) {
    assert.deepEqual(buildChatCompletionParams(classic, budget), { max_tokens: 123, temperature: 0.7 });
  }
});

test('an unknown model never receives a profile because of its name', () => {
  for (const name of ['gpt-6-example', 'gpt-5.6-terra-2', 'toString']) {
    assert.throws(() => buildChatCompletionParams(name, budget), /unsupported_openai_chat_model/, name);
  }
});

test('every selectable model has a positive price in code', () => {
  for (const name of ['gpt-5.6-terra', 'gpt-4o-mini', 'gpt-4.1-mini']) {
    const price = getChatModelPrice(name);
    assert.ok(price && price.inputPer1MUsd > 0 && price.outputPer1MUsd > 0, name);
  }
  assert.equal(getChatModelPrice('toString'), null);
});
