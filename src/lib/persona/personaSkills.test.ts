import assert from 'node:assert/strict';
import test from 'node:test';
import { PERSONA_SKILL_KEYS, normalizePersonaSkills, resolveActiveSkills } from './personaSkills';

const ALL_ON = { humanize: true, conversationContext: true, knowledgeAnswer: true };
const ALL_OFF = { humanize: false, conversationContext: false, knowledgeAnswer: false };

test('a persona without a stored choice has every skill on', () => {
  for (const raw of [undefined, null, {}, 'yes', 42, []]) {
    assert.deepEqual(normalizePersonaSkills(raw), ALL_ON);
  }
});

test('only an explicit false switches a skill off', () => {
  assert.deepEqual(normalizePersonaSkills({ humanize: false }), { ...ALL_ON, humanize: false });
  assert.deepEqual(normalizePersonaSkills(ALL_OFF), ALL_OFF);
  // Review focus 1: malformed values never switch a skill off.
  assert.deepEqual(
    normalizePersonaSkills({ humanize: 'false', conversationContext: null, knowledgeAnswer: 0 }),
    ALL_ON
  );
});

test('unknown keys are dropped', () => {
  assert.deepEqual(Object.keys(normalizePersonaSkills({ extra: true })).sort(), [...PERSONA_SKILL_KEYS].sort());
});

test('skills apply on paid plans only', () => {
  const stored = { humanize: true, conversationContext: false, knowledgeAnswer: true };
  assert.deepEqual(resolveActiveSkills(stored, 'free'), ALL_OFF);
  for (const plan of ['pro', 'max', 'enterprise'] as const) {
    assert.deepEqual(resolveActiveSkills(stored, plan), stored);
  }
});
