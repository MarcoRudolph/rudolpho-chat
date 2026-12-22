import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildSystemPrompt, normalizePersona, type NormalizedPersona } from './personaAi';
import { resolveActiveSkills } from './personaSkills';

const ALL_ON = { humanize: true, conversationContext: true, knowledgeAnswer: true };
const ALL_OFF = { humanize: false, conversationContext: false, knowledgeAnswer: false };
const PROMO = 'Do not include product links unless explicitly asked in the current message.';

/**
 * What buildSystemPrompt answered before skills existed, written once from the unchanged code.
 * Never regenerate this file to make a test pass.
 */
const BEFORE_SKILLS = JSON.parse(
  readFileSync(path.join(__dirname, 'promptBeforeSkills.fixture.json'), 'utf8')
) as Record<string, string>;

function promptBeforeSkills(surface: 'instagram' | 'telegram', transparencyMode: boolean): string {
  const prompt = BEFORE_SKILLS[`traits/${surface}/${transparencyMode}`];
  if (prompt === undefined) throw new Error(`no fixture for ${surface}/${transparencyMode}`);
  return prompt;
}

function persona(transparencyMode: boolean): NormalizedPersona {
  return {
    id: '1',
    active: true,
    transparencyMode,
    personality: { name: 'Mara', characterTraits: ['patient'] },
    productLinks: [],
    skills: ALL_ON,
  };
}

test('the fixture holds the prompt before skills for both surfaces and both transparency settings', () => {
  assert.equal(Object.keys(BEFORE_SKILLS).length, 8);
  for (const surface of ['instagram', 'telegram'] as const) {
    for (const transparencyMode of [true, false]) {
      const lines = promptBeforeSkills(surface, transparencyMode).split('\n');
      assert.ok(lines.includes(PROMO));
      assert.equal(lines.at(-1), 'Persona profile JSON: {"name":"Mara","characterTraits":["patient"]}');
      assert.ok(!lines.some((line) => line.startsWith('[Skill: ')));
    }
  }
});

test('AC1: with no active skill the prompt is exactly the prompt before skills', () => {
  for (const surface of ['instagram', 'telegram'] as const) {
    for (const transparencyMode of [true, false]) {
      assert.equal(
        buildSystemPrompt(persona(transparencyMode), PROMO, surface, ALL_OFF),
        promptBeforeSkills(surface, transparencyMode)
      );
    }
  }
});

test('review focus 4: a free user with every skill stored as on gets the prompt before skills', () => {
  const stored = persona(true);
  assert.equal(
    buildSystemPrompt(stored, PROMO, 'instagram', resolveActiveSkills(stored.skills, 'free')),
    promptBeforeSkills('instagram', true)
  );
});

test('AC4: active skills add their blocks between the promo line and the profile line', () => {
  const lines = buildSystemPrompt(persona(true), PROMO, 'instagram', ALL_ON).split('\n');
  const promo = lines.indexOf(PROMO);
  const humanize = lines.findIndex((line) => line.startsWith('[Skill: humanize]'));
  const context = lines.findIndex((line) => line.startsWith('[Skill: conversation_context]'));
  const knowledge = lines.findIndex((line) => line.startsWith('[Skill: knowledge_answer]'));
  const profile = lines.findIndex((line) => line.startsWith('Persona profile JSON: '));
  assert.ok(promo >= 0 && promo < humanize && humanize < context && context < knowledge && knowledge < profile);
  assert.equal(profile, lines.length - 1);
});

test('AC4: one skill adds only its own block and leaves the other lines as they were', () => {
  const only = { ...ALL_OFF, conversationContext: true };
  const prompt = buildSystemPrompt(persona(false), PROMO, 'telegram', only);
  assert.match(prompt, /\[Skill: conversation_context\]/);
  assert.doesNotMatch(prompt, /\[Skill: humanize\]|\[Skill: knowledge_answer\]/);
  const before = promptBeforeSkills('telegram', false).split('\n');
  const after = prompt.split('\n');
  const promo = before.indexOf(PROMO);
  assert.ok(promo >= 0);
  assert.deepEqual(after.slice(0, promo + 1), before.slice(0, promo + 1));
  assert.equal(after.at(-1), before.at(-1));
  assert.ok(after.length > before.length);
});

test('AC6: normalizePersona reads skills next to personality', () => {
  const personality = { name: 'Mara' };
  // Flat row: the top level; a missing choice is all on.
  assert.deepEqual(normalizePersona({ id: 1, data: { personality } }).skills, ALL_ON);
  assert.deepEqual(
    normalizePersona({ id: 1, data: { personality, skills: { humanize: false } } }).skills,
    { ...ALL_ON, humanize: false }
  );
  // Legacy nested row: the nested object.
  assert.deepEqual(
    normalizePersona({ id: 1, data: { data: { personality, skills: { knowledgeAnswer: false } } } }).skills,
    { ...ALL_ON, knowledgeAnswer: false }
  );
  // Both hold a value: the nested one counts.
  assert.deepEqual(
    normalizePersona({
      id: 1,
      data: { data: { personality, skills: { knowledgeAnswer: false } }, skills: { humanize: false } },
    }).skills,
    { ...ALL_ON, knowledgeAnswer: false }
  );
  // A top-level value next to a nested data is ignored.
  assert.deepEqual(
    normalizePersona({ id: 1, data: { data: { personality }, skills: { humanize: false } } }).skills,
    ALL_ON
  );
  // Garbage is on.
  assert.deepEqual(normalizePersona({ id: 1, data: { personality, skills: 'yes' } }).skills, ALL_ON);
});

test('skills never reach the profile JSON', () => {
  const normalized = normalizePersona({ id: 1, data: { personality: { name: 'Mara' }, skills: ALL_OFF } });
  assert.equal(
    buildSystemPrompt(normalized, PROMO, 'instagram', ALL_OFF).split('\n').at(-1),
    'Persona profile JSON: {"name":"Mara"}'
  );
});
