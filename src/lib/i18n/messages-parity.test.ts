import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defaultLocale, locales } from '../../config/i18n';
import { useI18n } from '../../hooks/useI18n';
import deMessages from '../../messages/de.json';
import enMessages from '../../messages/en.json';
import { BILLING_PLAN_CONFIG } from '../billing/plans';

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

// Plan texts once promised "20 messages" and "unlimited", which no plan ever offered. Numbers in the
// pricing texts come from BILLING_PLAN_CONFIG through placeholders; the terms spell them out.
for (const locale of locales) {
  test(`locale "${locale}" makes no wrong plan claims`, () => {
    const entries = [...flatten(load(locale)).entries()];
    const texts = (...prefixes: string[]) =>
      entries.filter(([key]) => prefixes.some((p) => key.startsWith(p))).flatMap(([, value]) => value);
    const pricing = texts('landing.pricing.', 'pricingPage.').join('\n');

    assert.doesNotMatch(pricing, /\d/);
    assert.doesNotMatch(
      [pricing, ...texts('terms.accounts.')].join('\n'),
      /unlimited|unbegrenzt|illimit|ilimit/i
    );
    for (const plan of ['free', 'pro'] as const) {
      const credits = texts(`terms.accounts.${plan}.items`)[0]?.replace(/\D/g, '');
      assert.equal(credits, String(BILLING_PLAN_CONFIG[plan].monthlyCredits));
    }
  });
}

test('useI18n reads the common texts from the message files', () => {
  const CloseLabel = ({ locale }: { locale: string }) =>
    createElement('i', null, useI18n(locale).tCommon('close'));
  for (const [locale, file] of [['en', enMessages], ['de', deMessages]] as const) {
    const original = file.common.close;
    file.common.close = 'changed in the file';
    try {
      assert.equal(renderToStaticMarkup(createElement(CloseLabel, { locale })), '<i>changed in the file</i>');
    } finally {
      file.common.close = original;
    }
  }
});
