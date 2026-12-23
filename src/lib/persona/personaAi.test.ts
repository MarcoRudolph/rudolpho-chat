import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSystemPrompt,
  generateAiReply,
  normalizePersona,
  personaToPrompt,
  type NormalizedPersona,
} from './personaAi';

const NO_SKILLS = { humanize: false, conversationContext: false, knowledgeAnswer: false };

const DISCLOSURE_INSTAGRAM =
  'Always disclose naturally that you are an AI assistant for this Instagram account.';
const DISCLOSURE_TELEGRAM =
  'Always disclose naturally that you are an AI assistant for this Telegram account.';

const persona = (overrides: Partial<NormalizedPersona> = {}): NormalizedPersona => ({
  id: '1',
  active: true,
  transparencyMode: true,
  personality: { name: 'Eden Roberts', description: 'Fitness creator from Berlin' },
  productLinks: [],
  skills: { humanize: true, conversationContext: true, knowledgeAnswer: true },
  ...overrides,
});

test('transparency on: the prompt tells the model to disclose it is an AI assistant', () => {
  assert.ok(buildSystemPrompt(persona(), '', 'instagram', NO_SKILLS).includes(DISCLOSURE_INSTAGRAM));
  assert.ok(buildSystemPrompt(persona(), '', 'telegram', NO_SKILLS).includes(DISCLOSURE_TELEGRAM));
});

test('transparency off: the prompt makes the model write as the persona itself', () => {
  for (const surface of ['instagram', 'telegram'] as const) {
    const prompt = buildSystemPrompt(persona({ transparencyMode: false }), '', surface, NO_SKILLS);
    assert.ok(prompt.startsWith('You are Eden Roberts, the person described in the persona profile'), surface);
    assert.ok(prompt.includes('Write in the first person as Eden Roberts.'), surface);
    assert.ok(!prompt.includes('Always disclose'), surface);
    assert.ok(!prompt.includes('personal account assistant'), surface);
    assert.ok(!prompt.includes('for a persona account'), surface);
  }
});

test('transparency off: a sincere direct question about AI still gets a truthful answer', () => {
  const prompt = buildSystemPrompt(persona({ transparencyMode: false }), '', 'instagram', NO_SKILLS);
  assert.match(prompt, /sincerely and directly asks whether they are talking to an AI or a bot/);
  assert.match(prompt, /truthfully/);
});

test('transparency off without a persona name falls back to a neutral description', () => {
  const prompt = buildSystemPrompt(
    persona({ transparencyMode: false, personality: { name: '   ' } }),
    '',
    'instagram',
    NO_SKILLS
  );
  assert.ok(prompt.startsWith('You are the account owner, the person described in the persona profile'));
});

test('transparency defaults to on when the stored persona does not set it', () => {
  const normalized = normalizePersona({ id: 7, data: { personality: { name: 'Eden Roberts' } } });
  assert.equal(normalized.transparencyMode, true);
});

test('the top-level switch wins over a stale value inside the personality', () => {
  const normalized = normalizePersona({
    id: 7,
    data: { transparencyMode: false, personality: { name: 'Eden Roberts', transparencyMode: true } },
  });
  assert.equal(normalized.transparencyMode, false);
});

test('the persona profile JSON never carries the transparency switch', () => {
  const json = personaToPrompt(
    persona({ personality: { name: 'Eden Roberts', transparencyMode: true } })
  );
  assert.ok(!json.includes('transparencyMode'));
  assert.ok(json.includes('Eden Roberts'));
});

test('a reply has a cost even when the env rates are missing', async (t) => {
  delete process.env.OPENAI_MODEL;
  delete process.env.OPENAI_COST_INPUT_PER_1M_USD;
  delete process.env.OPENAI_COST_OUTPUT_PER_1M_USD;
  process.env.OPENAI_USD_TO_EUR = '0.92';
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-test';
  t.after(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [{ message: { content: 'Hallo!' } }],
      usage: { prompt_tokens: 892, completion_tokens: 22, total_tokens: 914 },
    })
  );
  const reply = await generateAiReply('system', [], 'Hi', { maxReplyChars: 100 });
  // (892/1e6*2 + 22/1e6*12) * 0.92 = 0.00188416 EUR
  assert.equal(reply.apiCostMicros, 1_884);
});
