import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultLocale, locales } from '../../config/i18n';

// Review #21: every supported locale must define exactly the same translation keys as English,
// and every placeholder ({name}) used in English must be present in each translation.

type Messages = { [key: string]: string | string[] | Messages };

const messagesDir = join(__dirname, '..', '..', 'messages');

function load(locale: string): Messages {
  return JSON.parse(readFileSync(join(messagesDir, `${locale}.json`), 'utf8')) as Messages;
}

function flatten(node: Messages, prefix = '', out = new Map<string, string | string[]>()) {
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string' || Array.isArray(value)) out.set(path, value);
    else flatten(value, path, out);
  }
  return out;
}

const placeholders = (value: string | string[]) =>
  [...new Set((Array.isArray(value) ? value.join('\n') : value).match(/\{\w+\}/g) ?? [])].sort();

const reference = flatten(load(defaultLocale));

for (const locale of locales.filter((l) => l !== defaultLocale)) {
  test(`locale "${locale}" has the same keys as "${defaultLocale}"`, () => {
    const keys = flatten(load(locale));
    const missing = [...reference.keys()].filter((k) => !keys.has(k));
    const extra = [...keys.keys()].filter((k) => !reference.has(k));
    assert.deepEqual({ missing, extra }, { missing: [], extra: [] });
  });

  test(`locale "${locale}" keeps every placeholder`, () => {
    const keys = flatten(load(locale));
    const mismatched = [...reference.entries()]
      .filter(([k, v]) => keys.has(k) && placeholders(v).join() !== placeholders(keys.get(k)!).join())
      .map(([k]) => k);
    assert.deepEqual(mismatched, []);
  });
}
