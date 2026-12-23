import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { locales } from '@/config/i18n';
import de from '@/messages/de.json';
import en from '@/messages/en.json';
import es from '@/messages/es.json';
import fr from '@/messages/fr.json';
import it from '@/messages/it.json';
import pt from '@/messages/pt.json';
import { renderCreditNoticeEmail } from './creditNoticeEmail';

const messages = { de, en, es, fr, it, pt };

const base = {
  stage: 'empty' as const,
  locale: 'de',
  personaName: 'Sophia',
  creditsRemaining: 4,
  creditsTotal: 300,
  periodEnd: new Date('2027-01-01T00:00:00Z'),
  canUpgrade: true,
};

const previousSiteUrl = process.env.NEXT_PUBLIC_SITE_URL;
before(() => {
  process.env.NEXT_PUBLIC_SITE_URL = 'https://rudolpho-chat.de';
});
after(() => {
  if (previousSiteUrl === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
  else process.env.NEXT_PUBLIC_SITE_URL = previousSiteUrl;
});

test('empty notice in German', () => {
  const mail = renderCreditNoticeEmail(base);
  assert.equal(mail.subject, 'Sophia hat nicht mehr genug Credits zum Antworten');
  assert.match(mail.html, /Sophia hat nicht mehr genug Credits, um zuverlässig zu antworten/);
  assert.match(mail.html, /4 von 300/);
  assert.match(mail.html, /1\. Januar 2027/);
  assert.match(mail.html, /https:\/\/rudolpho-chat\.de\/pricing/);
  assert.match(mail.html, /https:\/\/rudolpho-chat\.de\/impressum/);
  assert.match(mail.html, /https:\/\/rudolpho-chat\.de\/privacy-new/);
  assert.match(mail.html, /<html lang="de"/);
  assert.doesNotMatch(mail.html, /<img|<link|<script/);
});

test('low notice names the replies left', () => {
  const mail = renderCreditNoticeEmail({ ...base, stage: 'low', creditsRemaining: 30 });
  assert.equal(mail.subject, 'Sophia hat bald keine Credits mehr');
  assert.match(mail.html, /noch für etwa 6 Antworten/);
});

test('without a higher plan the button leads to the dashboard', () => {
  const mail = renderCreditNoticeEmail({ ...base, canUpgrade: false });
  assert.match(mail.html, /https:\/\/rudolpho-chat\.de\/dashboard/);
  assert.doesNotMatch(mail.html, /\/pricing/);
});

test('the persona name is shown literally', () => {
  const mail = renderCreditNoticeEmail({ ...base, personaName: '<b>Eva</b> & {credits}' });
  assert.match(mail.html, /&lt;b&gt;Eva&lt;\/b&gt; &amp; \{credits\}/);
  assert.doesNotMatch(mail.html, /<b>Eva/);
  assert.ok(mail.subject.startsWith('<b>Eva</b> & {credits} hat nicht'));
});

test('line breaks do not reach the subject', () => {
  assert.ok(
    renderCreditNoticeEmail({ ...base, personaName: 'Eva\r\nBcc: x' }).subject.startsWith('Eva Bcc: x hat nicht')
  );
});

test('every language renders both stages completely, also without a name', () => {
  for (const locale of locales) {
    for (const stage of ['low', 'empty'] as const) {
      const mail = renderCreditNoticeEmail({ ...base, stage, locale, personaName: '  ' });
      assert.doesNotMatch(mail.subject + mail.html, /\{\w+\}|undefined|NaN/);
      assert.ok(mail.subject.startsWith(messages[locale].creditNotice.fallbackName));
    }
  }
});

test('an unknown language falls back to English', () => {
  for (const locale of [null, 'xx']) {
    assert.match(renderCreditNoticeEmail({ ...base, locale }).subject, /does not have enough credits/);
  }
});
