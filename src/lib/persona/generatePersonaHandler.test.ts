import assert from 'node:assert/strict';
import test from 'node:test';
import { validPersona } from './generatedPersona.fixture';
import { handleGeneratePersona, type GeneratePersonaDeps } from './generatePersonaHandler';

const MARKER = 'MARKER_7f3a_user_text';
const USAGE = { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 };

type ProviderReply = { status?: number; body?: unknown } | Error;

const completion = (content: string | null, finishReason = 'stop', usage: unknown = USAGE): ProviderReply => ({
  body: { choices: [{ message: { content }, finish_reason: finishReason }], usage },
});
const personaReply = (persona: unknown = validPersona) => completion(JSON.stringify(persona));

function harness(replies: ProviderReply[], overrides: Partial<GeneratePersonaDeps> = {}) {
  const calls = {
    fetch: [] as Array<{ messages: Array<{ role: string; content: string }>; body: Record<string, unknown> }>,
    reserve: 0,
    debits: [] as Array<{ totalTokens: number; platformMessageId: string; model: string }>,
    logs: [] as Array<{ event: string; details: Record<string, unknown> }>,
  };
  const queue = [...replies];
  const deps: GeneratePersonaDeps = {
    authenticate: async () => ({ userId: 'user-1' }),
    reserve: async () => {
      calls.reserve += 1;
      return { ok: true, reservationId: 'res-1', plan: 'free' };
    },
    recordDebit: async (input) => {
      calls.debits.push(input);
      return { ok: true };
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      calls.fetch.push({ messages: body.messages, body: body as unknown as Record<string, unknown> });
      const reply = queue.shift();
      if (!reply) throw new Error('unexpected provider call');
      if (reply instanceof Error) throw reply;
      return new Response(JSON.stringify(reply.body ?? {}), {
        status: reply.status ?? 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    apiKey: 'sk-test',
    model: 'gpt-5.6-terra',
    log: (event, details) => calls.logs.push({ event, details }),
    ...overrides,
  };
  const post = async (prompt: unknown) => {
    const response = await handleGeneratePersona(
      new Request('https://app.test/api/generate-persona', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
      }),
      deps
    );
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };
  const isSafetyCall = (i: number) => /content safety checker/.test(calls.fetch[i]?.messages[0]?.content ?? '');
  const generationCalls = () => calls.fetch.filter((_, i) => !isSafetyCall(i)).length;
  return { calls, post, generationCalls };
}

// --- Review 1: the safety check must fail closed --------------------------------------

const unavailableSafety: Array<[string, ProviderReply]> = [
  ['HTTP 400 with an error object', { status: 400, body: { error: { code: 'unsupported_parameter', message: MARKER } } }],
  ['timeout / network error', new Error(`timed out ${MARKER}`)],
  ['empty answer', completion('')],
  ['finish_reason=length', completion('saf', 'length')],
  ['unknown label', completion('probably fine')],
];

for (const [name, reply] of unavailableSafety) {
  test(`safety check unavailable (${name}) never reaches generation`, async () => {
    const h = harness([reply, personaReply()]);
    const res = await h.post('a calm yoga teacher');
    assert.equal(res.status, 503);
    assert.equal(res.json.persona, undefined);
    assert.equal(h.generationCalls(), 0);
    assert.equal(h.calls.fetch.length, 1);
    assert.equal(h.calls.logs.length, 1);
    assert.equal(h.calls.logs[0]?.details.stage, 'safety');
    assert.equal(JSON.stringify(h.calls.logs).includes(MARKER), false);
  });
}

test('safe classification leads to exactly one generation call', async () => {
  const h = harness([completion(' Safe.\n'), personaReply()]);
  const res = await h.post('a calm yoga teacher');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.persona, validPersona);
  assert.equal(h.generationCalls(), 1);
  assert.equal(h.calls.fetch.length, 2);
  assert.equal(h.calls.logs.length, 0);
});

test('a known rejection label is a content error, not a service error', async () => {
  const h = harness([completion('violent'), personaReply()]);
  const res = await h.post('something violent');
  assert.equal(res.status, 400);
  assert.equal(res.json.safetyIssue, 'violent');
  assert.equal(h.generationCalls(), 0);
  assert.equal(h.calls.debits.length, 1);
  assert.equal(h.calls.debits[0]?.totalTokens, 50);
});

test('random prompts skip the safety check', async () => {
  const h = harness([personaReply()]);
  const res = await h.post('random');
  assert.equal(res.status, 200);
  assert.equal(h.calls.fetch.length, 1);
  assert.equal(h.generationCalls(), 1);
});

// --- Review 2: only a structurally valid persona is returned --------------------------

const brokenPersonas: Array<[string, unknown]> = [
  ['string instead of list', { ...validPersona, childhoodExperiences: { ...validPersona.childhoodExperiences, educationLearning: 'school' } }],
  ['missing humor object', { ...validPersona, communicationStyle: { tone: 'a', wordChoice: 'b', responsePatterns: 'c' } }],
  ['numeric name', { ...validPersona, name: 42 }],
];

for (const [name, persona] of brokenPersonas) {
  test(`structurally invalid persona (${name}) is not returned`, async () => {
    const h = harness([personaReply(persona)]);
    const res = await h.post('random');
    assert.equal(res.status, 500);
    assert.equal(res.json.persona, undefined);
    assert.deepEqual(h.calls.logs.map((l) => l.details.category), ['invalid_shape']);
    assert.equal(h.calls.debits.length, 1);
  });
}

test('a valid persona inside a code block is returned', async () => {
  const h = harness([completion('```json\n' + JSON.stringify(validPersona) + '\n```')]);
  const res = await h.post('random');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.persona, validPersona);
});

test('a truncated generation is an error', async () => {
  const h = harness([completion(JSON.stringify(validPersona).slice(0, 200), 'length')]);
  const res = await h.post('random');
  assert.equal(res.status, 500);
  assert.deepEqual(h.calls.logs.map((l) => l.details.category), ['length']);
});

// --- Usage is debited exactly once -----------------------------------------------------

test('usage from safety check and generation is debited once, as one sum', async () => {
  const h = harness([completion('safe'), personaReply()]);
  await h.post('a calm yoga teacher');
  assert.equal(h.calls.debits.length, 1);
  assert.equal(h.calls.debits[0]?.totalTokens, 100);
  assert.equal(h.calls.debits[0]?.platformMessageId, 'persona:res-1');
  assert.equal(h.calls.debits[0]?.model, 'gpt-5.6-terra');
});

test('nothing is debited when the provider reported no usage', async () => {
  const h = harness([{ status: 404, body: { error: { code: 'model_not_found', message: 'gone' } } }]);
  const res = await h.post('random');
  assert.equal(res.status, 500);
  assert.equal(h.calls.debits.length, 0);
});

test('a failing debit does not change the response and is logged without content', async () => {
  const h = harness([personaReply()], {
    recordDebit: async () => {
      throw new Error(MARKER);
    },
  });
  const res = await h.post('random');
  assert.equal(res.status, 200);
  assert.deepEqual(h.calls.logs.map((l) => l.event), ['persona_usage_debit_failed']);
  assert.equal(JSON.stringify(h.calls.logs).includes(MARKER), false);
});

// --- Review 4: logs carry categories, never provider or user content -------------------

test('provider error text is not logged; status and code are', async () => {
  const h = harness([{ status: 400, body: { error: { code: 'unsupported_parameter', message: `bad value ${MARKER}` } } }]);
  const res = await h.post('random');
  assert.equal(res.status, 500);
  assert.deepEqual(h.calls.logs, [
    {
      event: 'persona_generation_failed',
      details: { stage: 'generation', category: 'provider_status', status: 400, providerCode: 'unsupported_parameter' },
    },
  ]);
  assert.equal(JSON.stringify(res.json).includes(MARKER), false);
});

test('a provider code that is not a plain identifier is dropped', async () => {
  const h = harness([{ status: 500, body: { error: { code: `oops ${MARKER}`, message: 'x' } } }]);
  await h.post('random');
  assert.equal(JSON.stringify(h.calls.logs).includes(MARKER), false);
  assert.equal(h.calls.logs[0]?.details.providerCode, undefined);
  assert.equal(h.calls.logs[0]?.details.status, 500);
});

test('malformed JSON in a code block is logged as invalid_json without the content', async () => {
  const h = harness([completion('```json\n{"name": "' + MARKER + '", \n```')]);
  const res = await h.post('random');
  assert.equal(res.status, 500);
  assert.deepEqual(h.calls.logs, [
    { event: 'persona_generation_failed', details: { stage: 'generation', category: 'invalid_json' } },
  ]);
});

test('a network failure during generation is logged as network without the message', async () => {
  const h = harness([new Error(MARKER)]);
  const res = await h.post('random');
  assert.equal(res.status, 500);
  assert.deepEqual(h.calls.logs.map((l) => l.details.category), ['network']);
  assert.equal(JSON.stringify(h.calls.logs).includes(MARKER), false);
});

// --- Review 7: the 500-unit limit is enforced before any reservation -------------------

const lengthCases: Array<[string, string, boolean]> = [
  ['500 ASCII characters', 'a'.repeat(500), true],
  ['501 ASCII characters', 'a'.repeat(501), false],
  ['250 emoji = 500 UTF-16 units', '😀'.repeat(250), true],
  ['251 emoji = 502 UTF-16 units', '😀'.repeat(251), false],
  ['499 ASCII + 1 emoji = 501 UTF-16 units', 'a'.repeat(499) + '😀', false],
];

for (const [name, prompt, accepted] of lengthCases) {
  test(`prompt length: ${name} is ${accepted ? 'accepted' : 'rejected'}`, async () => {
    const h = harness([completion('safe'), personaReply()]);
    const res = await h.post(prompt);
    if (accepted) {
      assert.equal(h.calls.reserve, 1);
      assert.equal(res.status, 200);
    } else {
      assert.equal(res.status, 400);
      assert.equal(h.calls.reserve, 0);
      assert.equal(h.calls.fetch.length, 0);
    }
  });
}

// --- Request shape and remaining guards ------------------------------------------------

test('requests use the model profile, JSON mode and the prompt as data', async () => {
  const h = harness([completion('safe'), personaReply()]);
  await h.post('a "quoted" yoga teacher');
  const [safety, generation] = h.calls.fetch;
  assert.equal(safety?.body.model, 'gpt-5.6-terra');
  assert.equal(safety?.body.max_completion_tokens, 16);
  assert.equal(safety?.body.reasoning_effort, 'none');
  assert.equal(safety?.body.max_tokens, undefined);
  assert.equal(generation?.body.max_completion_tokens, 1200);
  assert.deepEqual(generation?.body.response_format, { type: 'json_object' });
  assert.ok(generation?.messages.at(-1)?.content.includes(JSON.stringify('a "quoted" yoga teacher')));
});

test('unauthenticated, keyless and over-quota requests stop before the provider', async () => {
  const denied = harness([], { authenticate: async () => ({ response: Response.json({ error: 'Unauthorized' }, { status: 401 }) }) });
  assert.equal((await denied.post('random')).status, 401);
  assert.equal(denied.calls.reserve, 0);

  const keyless = harness([], { apiKey: undefined });
  assert.equal((await keyless.post('random')).status, 500);
  assert.equal(keyless.calls.reserve, 0);

  const limited = harness([], { reserve: async () => ({ ok: false, reason: 'rate_limited', limit: 5, plan: 'free' }) });
  assert.equal((await limited.post('random')).status, 429);
  assert.equal(limited.calls.fetch.length, 0);

  const broke = harness([], { reserve: async () => ({ ok: false, reason: 'insufficient_credits', remainingCredits: 0, requiredCredits: 3 }) });
  assert.equal((await broke.post('random')).status, 402);

  const nonString = harness([]);
  assert.equal((await nonString.post(42)).status, 400);
});

// --- Every failure names its stage to the caller, without content ----------------------

test('a failing quota check answers with its own code and logs the cause, not the query', async () => {
  const cause = Object.assign(new Error('connect ECONNREFUSED 203.0.113.7:5435'), { code: 'ECONNREFUSED' });
  const wrapped = Object.assign(new Error(`Failed query: insert into "billing_ledger" params: ${MARKER}`), { cause });
  const h = harness([], {
    reserve: async () => {
      throw wrapped;
    },
  });
  const res = await h.post('random');
  assert.equal(res.status, 500);
  assert.deepEqual(res.json, { error: 'Failed to generate persona', code: 'quota_check_failed' });
  assert.equal(h.calls.fetch.length, 0);
  assert.deepEqual(h.calls.logs, [
    {
      event: 'persona_quota_check_failed',
      details: { errorCode: 'ECONNREFUSED', reason: 'connect ECONNREFUSED 203.0.113.7:5435' },
    },
  ]);
  assert.equal(JSON.stringify(h.calls.logs).includes(MARKER), false);
});

test('a quota failure without a code or message still logs a bounded reason', async () => {
  const h = harness([], {
    reserve: async () => {
      throw new Error('x'.repeat(500));
    },
  });
  await h.post('random');
  assert.equal(h.calls.logs[0]?.details.errorCode, undefined);
  assert.equal(String(h.calls.logs[0]?.details.reason).length, 200);

  const odd = harness([], {
    reserve: async () => {
      throw 'not an error';
    },
  });
  assert.equal((await odd.post('random')).json.code, 'quota_check_failed');
  assert.deepEqual(odd.calls.logs[0]?.details, {});
});

test('generation and safety failures answer with stage and category', async () => {
  const provider = harness([{ status: 404, body: { error: { code: 'model_not_found', message: MARKER } } }]);
  assert.deepEqual((await provider.post('random')).json, {
    error: 'Failed to generate persona',
    code: 'generation_provider_status',
  });

  const shape = harness([personaReply({ name: MARKER })]);
  const shapeRes = await shape.post('random');
  assert.equal(shapeRes.json.code, 'generation_invalid_shape');
  assert.equal(JSON.stringify(shapeRes.json).includes(MARKER), false);

  const safety = harness([new Error(MARKER)]);
  const safetyRes = await safety.post('a calm yoga teacher');
  assert.equal(safetyRes.status, 503);
  assert.deepEqual(safetyRes.json, { error: 'Safety check unavailable', code: 'safety_network' });
});

test('a model without a price is refused before any quota or provider call', async () => {
  delete process.env.OPENAI_COST_INPUT_PER_1M_USD;
  delete process.env.OPENAI_COST_OUTPUT_PER_1M_USD;
  const h = harness([personaReply()], { model: 'gpt-6-example' });
  const res = await h.post('random');
  assert.equal(res.status, 500);
  assert.equal(res.json.code, 'model_price_missing');
  assert.equal(h.calls.reserve, 0);
  assert.equal(h.calls.fetch.length, 0);
  assert.equal(h.calls.debits.length, 0);
  assert.equal(h.calls.logs[0]?.event, 'persona_model_price_missing');
});
