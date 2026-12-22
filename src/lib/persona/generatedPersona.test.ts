import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PERSONA_COMPACTNESS_LIMITS,
  assessPersonaCompactness,
  mapGeneratedPersonaToPersonality,
  parseGeneratedPersona,
} from './generatedPersona';
import { validPersona } from './generatedPersona.fixture';
import { personaToPrompt } from './personaAi';

const withPatch = (patch: Record<string, unknown>) => JSON.stringify({ ...validPersona, ...patch });

test('parses raw JSON and a fenced code block, and strips unknown keys', () => {
  const raw = parseGeneratedPersona(withPatch({ extra: 'dropped' }));
  assert.equal(raw.ok, true);
  assert.deepEqual(raw.ok && raw.persona, validPersona);

  const fenced = parseGeneratedPersona('Here you go:\n```json\n' + JSON.stringify(validPersona) + '\n```');
  assert.deepEqual(fenced.ok && fenced.persona, validPersona);
});

test('rejects structurally wrong personas that are still valid JSON', () => {
  const stringInsteadOfList = withPatch({
    childhoodExperiences: { ...validPersona.childhoodExperiences, educationLearning: 'school' },
  });
  const missingHumor = withPatch({
    communicationStyle: { tone: 'a', wordChoice: 'b', responsePatterns: 'c' },
  });
  const numericName = withPatch({ name: 42 });
  const missingKey = Object.fromEntries(Object.entries(validPersona).filter(([key]) => key !== 'areasOfInterest'));

  for (const content of [stringInsteadOfList, missingHumor, numericName, JSON.stringify(missingKey), '[]', 'null']) {
    assert.deepEqual(parseGeneratedPersona(content), { ok: false, reason: 'invalid_shape' }, content.slice(0, 40));
  }
});

test('reports invalid JSON without carrying any of the content', () => {
  const marker = 'MARKER_7f3a';
  for (const content of [`not json ${marker}`, '```json\n{"name": ' + marker + '\n```', '', undefined, 42]) {
    const result = parseGeneratedPersona(content);
    assert.deepEqual(result, { ok: false, reason: 'invalid_json' });
    assert.equal(JSON.stringify(result).includes(marker), false);
  }
});

test('a structurally valid but bloated series fails the compactness criterion', () => {
  const bloated = Array.from({ length: 6 }, () => ({ chars: 4_900, outputTokens: 1_000 }));
  const result = assessPersonaCompactness(bloated);
  assert.equal(result.pass, false);
  assert.equal(result.medianChars, 4_900);
  assert.ok(result.failures.length >= 2);
});

test('a compact series passes; one outlier above the maximum fails it', () => {
  const compact = [1_650, 1_700, 1_720, 1_800, 1_900].map((chars) => ({ chars, outputTokens: 450 }));
  assert.equal(assessPersonaCompactness(compact).pass, true);

  const outlier = [...compact.slice(0, 4), { chars: PERSONA_COMPACTNESS_LIMITS.maxChars + 1, outputTokens: 450 }];
  assert.equal(assessPersonaCompactness(outlier).pass, false);

  const tokenHeavy = compact.map((sample) => ({ ...sample, outputTokens: PERSONA_COMPACTNESS_LIMITS.medianOutputTokens + 1 }));
  assert.equal(assessPersonaCompactness(tokenHeavy).pass, false);
  assert.equal(assessPersonaCompactness([]).pass, false);
});

test('the personality the dashboard stores reaches the DM prompt untruncated', () => {
  assert.ok(JSON.stringify(validPersona).length <= PERSONA_COMPACTNESS_LIMITS.medianChars);
  const stored = { ...mapGeneratedPersonaToPersonality(validPersona), userId: 'user-1234' };
  const prompt = personaToPrompt({
    id: '1',
    active: true,
    transparencyMode: true,
    personality: stored,
    productLinks: [],
    skills: { humanize: true, conversationContext: true, knowledgeAnswer: true },
  });
  assert.ok(prompt.length < 5_000);
  const roundTrip = JSON.parse(prompt) as typeof stored;
  assert.deepEqual(roundTrip.communicationStyle, validPersona.communicationStyle);
  assert.deepEqual(roundTrip.communicationStyle.humor, validPersona.communicationStyle.humor);
});

test('mapping keeps the dashboard defaults for missing parts', () => {
  const mapped = mapGeneratedPersonaToPersonality(null);
  assert.equal(mapped.name, '');
  assert.deepEqual(mapped.childhoodExperiences.educationLearning, []);
  assert.deepEqual(mapped.communicationStyle.humor, {
    humorEnabled: false,
    humorTypes: [],
    humorIntensity: '',
    humorExclusionTopics: [],
  });
  assert.equal(mapped.delayMin, 5);
  assert.equal(mapped.delayMax, 10);
  assert.equal(mapped.transparencyMode, true);
});
