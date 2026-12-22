import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSkillInstructions } from './personaSkills';

const ALL_ON = { humanize: true, conversationContext: true, knowledgeAnswer: true };
const ALL_OFF = { humanize: false, conversationContext: false, knowledgeAnswer: false };

test('no active skill adds no block', () => {
  assert.deepEqual(buildSkillInstructions(ALL_OFF), []);
});

test('AC4: active skills add their blocks in the order of the panel', () => {
  const blocks = buildSkillInstructions(ALL_ON);
  assert.equal(blocks.length, 3);
  assert.ok(blocks[0]?.startsWith('[Skill: humanize] '));
  assert.ok(blocks[1]?.startsWith('[Skill: conversation_context] '));
  assert.ok(blocks[2]?.startsWith('[Skill: knowledge_answer] '));
});

test('AC4: one skill adds only its own block', () => {
  const only = buildSkillInstructions({ ...ALL_OFF, conversationContext: true });
  assert.equal(only.length, 1);
  assert.ok(only[0]?.startsWith('[Skill: conversation_context] '));
  const two = buildSkillInstructions({ ...ALL_ON, conversationContext: false });
  assert.equal(two.length, 2);
  assert.ok(two[0]?.startsWith('[Skill: humanize] '));
  assert.ok(two[1]?.startsWith('[Skill: knowledge_answer] '));
});
