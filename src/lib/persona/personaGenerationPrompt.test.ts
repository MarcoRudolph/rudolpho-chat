import assert from 'node:assert/strict';
import test from 'node:test';
import { generatedPersonaSchema } from './generatedPersona';
import { PERSONA_STRUCTURE, buildPersonaGenerationPrompt } from './personaGenerationPrompt';

test('the structure sent to the model is exactly what the validator accepts', () => {
  const parsed = generatedPersonaSchema.safeParse({ ...PERSONA_STRUCTURE, name: 'x' });
  assert.equal(parsed.success, true);
  assert.deepEqual(Object.keys(PERSONA_STRUCTURE).sort(), Object.keys(generatedPersonaSchema.shape).sort());
});

test('prompt carries the structure, the compact rules and the random branch', () => {
  const prompt = buildPersonaGenerationPrompt('random');
  assert.ok(prompt.includes(JSON.stringify(PERSONA_STRUCTURE)));
  assert.match(prompt, /random, unique persona/);
  assert.match(prompt, /1,?800 characters/);
  assert.match(prompt, /2-3 items/);
  assert.doesNotMatch(prompt, /3-5/);
});

test('prompt embeds the user description as data', () => {
  const prompt = buildPersonaGenerationPrompt('a calm yoga teacher from Lisbon');
  assert.ok(prompt.includes(JSON.stringify('a calm yoga teacher from Lisbon')));
  assert.doesNotMatch(prompt, /random, unique persona/);
});
