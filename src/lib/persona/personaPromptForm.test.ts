import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { PERSONA_PROMPT_MAX_CHARS } from './personaGenerationConstants';

// Static check (no browser available in the test run): the prompt form must enforce the
// limit on the textarea itself — a counter alone does not stop input — and both must use
// the constant the server validates against. Typing/paste behaviour is not covered here.
const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8');

test('the prompt form binds textarea limit and counter to the shared constant', () => {
  const modal = read('src/components/ui/AIPersonaBuilderModal.tsx');
  assert.match(
    modal,
    /import\s*\{\s*PERSONA_PROMPT_MAX_CHARS\s*\}\s*from\s*'@\/lib\/persona\/personaGenerationConstants'/
  );
  const textarea = modal.match(/<textarea[\s\S]*?\/>/)?.[0] ?? '';
  assert.match(textarea, /maxLength=\{PERSONA_PROMPT_MAX_CHARS\}/);
  assert.match(modal, /\{prompt\.length\}\s*\/\s*\{PERSONA_PROMPT_MAX_CHARS\}/);
  assert.doesNotMatch(modal, /maxLength=\{?["']?\d/);
});

test('the server validates against the same constant, which stays client-safe', () => {
  assert.equal(PERSONA_PROMPT_MAX_CHARS, 500);
  assert.match(read('src/lib/persona/generatePersonaHandler.ts'), /userPrompt\.length > PERSONA_PROMPT_MAX_CHARS/);
  const constants = read('src/lib/persona/personaGenerationConstants.ts');
  assert.doesNotMatch(constants, /^import /m);
});
