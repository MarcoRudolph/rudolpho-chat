import assert from 'node:assert/strict';
import test from 'node:test';
import {
  keepStoredSkills,
  normalizePersonaSkills,
  readStoredSkills,
  resolveActiveSkills,
  splitPersonaSkills,
} from './personaSkills';

const ALL_ON = { humanize: true, conversationContext: true, knowledgeAnswer: true };
const personality = { name: 'Mara' };

test('readStoredSkills reads skills next to personality', () => {
  // Flat row: the top level of data.
  assert.deepEqual(readStoredSkills({ personality, skills: { humanize: false } }), { humanize: false });
  assert.equal(readStoredSkills({ personality }), undefined);
  // Legacy nested row: the nested object.
  assert.deepEqual(
    readStoredSkills({ data: { personality, skills: { knowledgeAnswer: false } } }),
    { knowledgeAnswer: false }
  );
  // Both hold a value: the nested one counts.
  assert.deepEqual(
    readStoredSkills({ data: { personality, skills: { humanize: false } }, skills: { conversationContext: false } }),
    { humanize: false }
  );
  // A top-level value next to a nested data is ignored.
  assert.equal(readStoredSkills({ data: { personality }, skills: { humanize: false } }), undefined);
});

test('readStoredSkills returns the raw stored value and undefined for non-objects', () => {
  assert.equal(readStoredSkills({ personality, skills: 'yes' }), 'yes');
  assert.equal(readStoredSkills({ personality, skills: null }), null);
  for (const raw of [undefined, null, 'text', 42]) {
    assert.equal(readStoredSkills(raw), undefined);
  }
});

test('keepStoredSkills stores an edit that carries skills as sent', () => {
  const stored = { personality, skills: { humanize: false } };
  const incoming = { personality: { name: 'New' }, skills: ALL_ON };
  assert.deepEqual(keepStoredSkills(incoming, stored), incoming);
  // A value sent by hand is stored as sent, whatever it is.
  const byHand = { personality: { name: 'New' }, skills: null };
  assert.deepEqual(keepStoredSkills(byHand, stored), byHand);
});

test('keepStoredSkills keeps the stored choice when the edit carries none', () => {
  const stored = { personality, skills: { humanize: true, conversationContext: false, knowledgeAnswer: true } };
  const incoming = { personality: { name: 'New name' }, productLinks: [], transparencyMode: true };
  const result = keepStoredSkills(incoming, stored);
  assert.deepEqual(result, { ...incoming, skills: stored.skills });
  assert.equal('skills' in incoming, false, 'the incoming object is not changed');
  // AC11: the stored false is still false for the next paid reply.
  const next = resolveActiveSkills(normalizePersonaSkills(readStoredSkills(result)), 'pro');
  assert.equal(next.conversationContext, false);
});

test('keepStoredSkills takes the stored choice of a legacy nested row from the nested object', () => {
  const stored = { data: { personality, skills: { knowledgeAnswer: false } }, skills: { knowledgeAnswer: true } };
  const result = keepStoredSkills({ personality: { name: 'New' } }, stored);
  assert.deepEqual(result.skills, { knowledgeAnswer: false });
});

test('keepStoredSkills writes the edit as sent when nothing is stored', () => {
  const incoming = { personality: { name: 'New' }, productLinks: [] };
  const nothingStored = [
    undefined,
    null,
    {},
    { personality },
    // A top-level value next to a nested data is not a stored choice.
    { data: { personality }, skills: { humanize: false } },
  ];
  for (const stored of nothingStored) {
    const result = keepStoredSkills(incoming, stored);
    assert.deepEqual(result, incoming);
    assert.equal('skills' in result, false);
  }
});

test('splitPersonaSkills takes skills out of the personality and normalises them', () => {
  const form = {
    name: 'Mara',
    systemPrompt: 'be kind',
    skills: { humanize: false, conversationContext: true, knowledgeAnswer: true },
  };
  const split = splitPersonaSkills(form);
  assert.deepEqual(split.personality, { name: 'Mara', systemPrompt: 'be kind' });
  assert.equal('skills' in split.personality, false);
  assert.deepEqual(split.skills, { humanize: false, conversationContext: true, knowledgeAnswer: true });
  assert.equal('skills' in form, true, 'the form state is not changed');
});

test('splitPersonaSkills sends every skill on for a form without a choice', () => {
  // A variable, not an inline literal: an inline literal without `skills` fails the excess property check (TS2353).
  const noChoice: { name: string; skills?: unknown } = { name: 'Mara' };
  assert.deepEqual(splitPersonaSkills(noChoice).skills, ALL_ON);
  assert.deepEqual(splitPersonaSkills({ name: 'Mara', skills: 'yes' }).skills, ALL_ON);
});
