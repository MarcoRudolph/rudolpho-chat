import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { PERSONA_SKILL_KEYS } from './personaSkills';

test('review focus 5: every skill has a name and a description in the English messages', () => {
  const messages = JSON.parse(
    readFileSync(join(__dirname, '..', '..', 'messages', 'en.json'), 'utf8')
  ) as { dashboard: { skills?: Record<string, unknown> } };
  const skills = messages.dashboard.skills ?? {};
  for (const key of ['title', 'subtitle', 'paidOnly']) {
    assert.equal(typeof skills[key], 'string', key);
  }
  assert.equal(skills.paidOnly, 'Only paid plans');
  for (const key of PERSONA_SKILL_KEYS) {
    const entry = (skills[key] ?? {}) as Record<string, unknown>;
    assert.ok(typeof entry.name === 'string' && entry.name.length > 0, `${key}.name`);
    assert.ok(typeof entry.description === 'string' && entry.description.length > 0, `${key}.description`);
  }
});
