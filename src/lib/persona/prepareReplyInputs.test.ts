import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { normalizePersona, prepareReplyInputs, type NormalizedPersona } from './personaAi';
import { splitPersonaSkills, type HistoryRow, type PersonaSkills } from './personaSkills';

const ALL_ON = { humanize: true, conversationContext: true, knowledgeAnswer: true };
const ALL_OFF = { humanize: false, conversationContext: false, knowledgeAnswer: false };
const MIXED = { humanize: true, conversationContext: false, knowledgeAnswer: true };
const ONLY_CONTEXT = { humanize: false, conversationContext: true, knowledgeAnswer: false };
const PROMO = 'Do not include product links unless explicitly asked in the current message.';
const NOW = new Date('2026-12-22T12:00:00Z');
const CURRENT = 'id-0';

const SURFACES = ['instagram', 'telegram'] as const;
const PAID_PLANS = ['pro', 'max', 'enterprise'] as const;

const HUMANIZE = '[Skill: humanize]';
const CONTEXT = '[Skill: conversation_context]';
const KNOWLEDGE = '[Skill: knowledge_answer]';

function persona(skills: PersonaSkills, transparencyMode = true): NormalizedPersona {
  return { id: '1', active: true, transparencyMode, personality: { name: 'Mara' }, productLinks: [], skills };
}

/** 60 rows of the last hour, newest first; row 0 is the current message. */
const THREAD: HistoryRow[] = Array.from({ length: 60 }, (_, index) => ({
  platformMessageId: `id-${index}`,
  direction: index % 2 === 0 ? 'incoming' : 'outgoing',
  messageText: `m${index}`,
  sentAt: new Date(NOW.getTime() - index * 60_000),
}));

function loader(rows: HistoryRow[] = THREAD) {
  const limits: number[] = [];
  return {
    limits,
    loadNewestRows: async (limit: number) => {
      limits.push(limit);
      return rows.slice(0, limit);
    },
  };
}

async function inputs(
  stored: NormalizedPersona,
  plan: 'free' | 'pro' | 'max' | 'enterprise',
  surface: 'instagram' | 'telegram' = 'instagram',
  rows: HistoryRow[] = THREAD
) {
  const source = loader(rows);
  const result = await prepareReplyInputs({
    persona: stored,
    plan,
    surface,
    promoInstruction: PROMO,
    currentMessageId: CURRENT,
    now: NOW,
    loadNewestRows: source.loadNewestRows,
  });
  // Row 10 of the test table: one read of the thread per reply, in every case of this file.
  assert.equal(source.limits.length, 1, `the loader runs exactly once per reply (${plan}, ${surface})`);
  return { ...result, limits: source.limits };
}

/** Today's prompt: the entries `plain/…` of the fixture that ST-007 wrote from the unchanged code. */
const BEFORE_SKILLS = JSON.parse(
  readFileSync(path.join(__dirname, 'promptBeforeSkills.fixture.json'), 'utf8')
) as Record<string, string>;

function promptBeforeSkills(surface: 'instagram' | 'telegram', transparencyMode: boolean): string {
  const prompt = BEFORE_SKILLS[`plain/${surface}/${transparencyMode}`];
  if (prompt === undefined) throw new Error(`no fixture for ${surface}/${transparencyMode}`);
  return prompt;
}

/** Today's history, as the old pipelines built it: the chain of `getRecentThreadMessages` on 20 rows. */
function historyBeforeSkills(rows: HistoryRow[]): Array<{ role: 'user' | 'assistant'; content: string }> {
  return rows
    .slice(0, 20)
    .filter(
      (row) =>
        row.platformMessageId !== CURRENT &&
        typeof row.messageText === 'string' &&
        row.messageText.trim().length > 0 &&
        (row.direction === 'incoming' || row.direction === 'outgoing')
    )
    .reverse()
    .map((row) => ({
      role: row.direction === 'incoming' ? 'user' : 'assistant',
      content: row.messageText as string,
    }));
}

/** The skill blocks of a prompt, by the beginning of their first line, in prompt order. */
function skillHeaders(prompt: string): string[] {
  return prompt
    .split('\n')
    .map((line) => /^\[Skill: [a-z_]+\]/.exec(line)?.[0])
    .filter((header): header is string => header !== undefined);
}

/** Everything between the promo instruction and the persona profile: the skill blocks, word for word. */
function skillSection(prompt: string): string[] {
  const lines = prompt.split('\n');
  const start = lines.indexOf(PROMO);
  assert.notEqual(start, -1, 'the prompt carries the promo instruction');
  return lines.slice(start + 1, -1);
}

test('free plan: limit 20, the prompt and the history of today, whatever is stored (row 1)', async () => {
  for (const surface of SURFACES) {
    for (const transparencyMode of [true, false]) {
      const result = await inputs(persona(ALL_ON, transparencyMode), 'free', surface);

      assert.deepEqual(result.limits, [20], `${surface}/${transparencyMode}`);
      assert.equal(result.systemPrompt, promptBeforeSkills(surface, transparencyMode));
      assert.deepEqual(result.history, historyBeforeSkills(THREAD));
      assert.equal(result.history.length, 19);
    }
  }
});

test('free plan: the stored choice changes nothing (row 2, A1, A3)', async () => {
  for (const surface of SURFACES) {
    const allOn = await inputs(persona(ALL_ON), 'free', surface);
    const allOff = await inputs(persona(ALL_OFF), 'free', surface);
    const mixed = await inputs(persona(MIXED), 'free', surface);

    assert.deepEqual(allOff, allOn, surface);
    assert.deepEqual(mixed, allOn, surface);
    assert.deepEqual(mixed, allOff, surface);
    assert.deepEqual(skillHeaders(allOn.systemPrompt), []);
  }
});

test('paid plans with every skill: limit 100, the long history and the three blocks (row 3)', async () => {
  for (const plan of PAID_PLANS) {
    const result = await inputs(persona(ALL_ON), plan);

    assert.deepEqual(result.limits, [100], plan);
    assert.equal(result.history.length, 59, plan);
    assert.deepEqual(skillHeaders(result.systemPrompt), [HUMANIZE, CONTEXT, KNOWLEDGE], plan);
  }
});

test('paid plan without conversationContext: limit 20, the history of today, two blocks (row 4)', async () => {
  const result = await inputs(persona(MIXED), 'pro');

  assert.deepEqual(result.limits, [20]);
  assert.deepEqual(result.history, historyBeforeSkills(THREAD));
  assert.deepEqual(skillHeaders(result.systemPrompt), [HUMANIZE, KNOWLEDGE]);
  assert.ok(!result.systemPrompt.includes(CONTEXT));
});

test('paid plan with conversationContext only: limit 100, the long history, one block (row 5)', async () => {
  const result = await inputs(persona(ONLY_CONTEXT), 'pro');

  assert.deepEqual(result.limits, [100]);
  assert.deepEqual(skillHeaders(result.systemPrompt), [CONTEXT]);
  assert.equal(result.history.length, 59);
});

test('paid plan with every skill off gives the reply inputs of the free plan (row 6)', async () => {
  for (const surface of SURFACES) {
    const paid = await inputs(persona(ALL_OFF), 'pro', surface);
    const free = await inputs(persona(ALL_ON), 'free', surface);

    assert.deepEqual(paid, free, surface);
    assert.deepEqual(paid.limits, [20], surface);
    assert.equal(paid.systemPrompt, promptBeforeSkills(surface, true));
  }
});

test('downgrade and upgrade: the stored choice gives the same reply inputs again (row 7, A4)', async () => {
  const stored = persona({ humanize: false, conversationContext: true, knowledgeAnswer: true });

  const before = await inputs(stored, 'pro');
  const downgraded = await inputs(stored, 'free');
  const upgraded = await inputs(stored, 'pro');

  assert.deepEqual(upgraded, before);
  assert.deepEqual(before.limits, [100]);
  assert.deepEqual(skillHeaders(before.systemPrompt), [CONTEXT, KNOWLEDGE]);

  // In between, the reply is the one of the free plan.
  assert.deepEqual(downgraded, await inputs(persona(ALL_OFF), 'free'));
  assert.deepEqual(downgraded.limits, [20]);
  assert.equal(downgraded.systemPrompt, promptBeforeSkills('instagram', true));
  assert.deepEqual(downgraded.history, historyBeforeSkills(THREAD));
});

test('the history without conversationContext is the end of the history with it (row 8, A2)', async () => {
  const long = await inputs(persona(ALL_ON), 'pro');
  const short = await inputs(persona(MIXED), 'pro');

  assert.ok(short.history.length > 0);
  assert.ok(short.history.length < long.history.length);
  assert.deepEqual(long.history.slice(-short.history.length), short.history);
});

test('instagram and telegram get the same history, blocks and limit for one stored choice (row 9, G6)', async () => {
  for (const skills of [ALL_ON, MIXED, ONLY_CONTEXT]) {
    const instagram = await inputs(persona(skills), 'pro', 'instagram');
    const telegram = await inputs(persona(skills), 'pro', 'telegram');

    assert.deepEqual(telegram.history, instagram.history);
    assert.deepEqual(telegram.limits, instagram.limits);
    assert.deepEqual(skillSection(telegram.systemPrompt), skillSection(instagram.systemPrompt));
    assert.deepEqual(skillHeaders(telegram.systemPrompt), skillHeaders(instagram.systemPrompt));
    assert.ok(skillHeaders(instagram.systemPrompt).length > 0);
  }
});

test('the loader runs exactly once per reply, on every plan, surface and choice (row 10)', async () => {
  for (const plan of ['free', ...PAID_PLANS] as const) {
    for (const surface of SURFACES) {
      for (const skills of [ALL_ON, ALL_OFF, MIXED, ONLY_CONTEXT]) {
        for (const rows of [THREAD, []]) {
          const result = await inputs(persona(skills), plan, surface, rows);

          assert.equal(result.limits.length, 1, `${plan}/${surface}`);
        }
      }
    }
  }
});

test('an empty thread still gets the block of conversation_context (row 11)', async () => {
  const result = await inputs(persona(ALL_ON), 'pro', 'instagram', []);

  assert.deepEqual(result.history, []);
  assert.ok(result.systemPrompt.includes(CONTEXT));
  assert.deepEqual(result.limits, [100]);
});

test('what a save stores is what the next paid reply uses (row 12)', async () => {
  const { personality, skills } = splitPersonaSkills({
    name: 'Mara',
    skills: { humanize: false, conversationContext: true, knowledgeAnswer: false },
  });
  const stored = normalizePersona({
    id: 1,
    data: { personality, productLinks: [], transparencyMode: true, skills },
  });

  assert.deepEqual(stored.skills, skills);
  assert.equal('skills' in stored.personality, false);

  const result = await inputs(stored, 'pro');

  assert.deepEqual(result.limits, [100]);
  assert.deepEqual(skillHeaders(result.systemPrompt), [CONTEXT]);
  assert.equal(result.systemPrompt.split('\n').at(-1), 'Persona profile JSON: {"name":"Mara"}');
});

test('the current message is never part of the history (row 13)', async () => {
  for (const plan of ['free', 'pro'] as const) {
    const result = await inputs(persona(ALL_ON), plan);

    assert.ok(result.history.length > 0, plan);
    assert.ok(
      result.history.every((entry) => entry.content !== 'm0'),
      plan
    );
  }
});
