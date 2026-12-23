import { defaultLocale, locales, type Locale } from '@/config/i18n';
import { TYPICAL_REPLY_CREDITS } from '@/lib/billing/plans';
import de from '@/messages/de.json';
import en from '@/messages/en.json';
import es from '@/messages/es.json';
import fr from '@/messages/fr.json';
import it from '@/messages/it.json';
import pt from '@/messages/pt.json';
import type { EmailContent } from './sendEmail';

export type CreditNoticeStage = 'low' | 'empty';

const TEXTS: Record<Locale, typeof en.creditNotice> = {
  en: en.creditNotice,
  de: de.creditNotice,
  fr: fr.creditNotice,
  es: es.creditNotice,
  it: it.creditNotice,
  pt: pt.creditNotice,
};

/** Colors of the landing page and the pricing cards. */
const COLOR = {
  page: '#15192a',
  card: '#232946',
  line: '#334269',
  pink: '#f3aacb',
  blue: '#a3bffa',
  text: '#e6ebfc',
  white: '#ffffff',
};
const FONT = "font-family:Inter,'Segoe UI',Helvetica,Arial,sans-serif;";
const TABLE = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';

const HTML_ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ENTITIES[char] ?? char);
}

function siteUrl(): string {
  return process.env.NEXT_PUBLIC_SITE_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://rudolpho-chat.de';
}

function isLocale(value: string | null): value is Locale {
  return (locales as readonly (string | null)[]).includes(value);
}

/** Subject and HTML of the credit notice. Resend derives the plain text part from the HTML. */
export function renderCreditNoticeEmail(input: {
  stage: CreditNoticeStage;
  locale: string | null;
  /** `personality.name` as stored: user input. */
  personaName: unknown;
  creditsRemaining: number;
  creditsTotal: number;
  periodEnd: Date;
  canUpgrade: boolean;
}): EmailContent {
  const locale = isLocale(input.locale) ? input.locale : defaultLocale;
  const texts = TEXTS[locale];
  const stageTexts = texts[input.stage];

  const cleanName = typeof input.personaName === 'string' ? input.personaName.replace(/\s+/g, ' ').trim() : '';
  const persona = cleanName || texts.fallbackName;

  const number = new Intl.NumberFormat(locale);
  const values: Record<string, string> = {
    persona,
    credits: number.format(input.creditsRemaining),
    total: number.format(input.creditsTotal),
    replies: number.format(Math.floor(input.creditsRemaining / TYPICAL_REPLY_CREDITS)),
    date: new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(input.periodEnd),
  };
  // One pass per text, so a name such as `{credits}` stays as it is.
  const fill = (text: string) => text.replace(/\{(\w+)\}/g, (placeholder, key: string) => values[key] ?? placeholder);
  const html = (text: string) => escapeHtml(fill(text));

  const share = input.creditsTotal > 0 ? input.creditsRemaining / input.creditsTotal : 0;
  const percent = Math.min(100, Math.max(0, Math.round(share * 100)));
  const meterCell = (width: number, color: string) =>
    width > 0
      ? `<td width="${width}%" bgcolor="${color}" style="width:${width}%;height:8px;line-height:8px;font-size:0;background-color:${color};">&nbsp;</td>`
      : '';

  const site = escapeHtml(siteUrl());
  const button = input.canUpgrade
    ? { href: `${site}/pricing`, label: html(texts.ctaUpgrade) }
    : { href: `${site}/dashboard`, label: html(texts.ctaDashboard) };
  const initial = escapeHtml((Array.from(persona)[0] ?? '').toLocaleUpperCase(locale));

  const subject = fill(stageTexts.subject);
  const paragraph = (text: string, margin = '0 0 16px') =>
    `<p style="margin:${margin};${FONT}font-size:16px;line-height:1.6;color:${COLOR.text};word-break:break-word;">${text}</p>`;
  const footerLink = (path: string, label: string) =>
    `<a href="${site}${path}" style="color:${COLOR.blue};text-decoration:underline;">${label}</a>`;

  return {
    subject,
    html: `<!DOCTYPE html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:${COLOR.page};">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;color:${COLOR.page};">${html(stageTexts.preheader)}</div>
<table ${TABLE} width="100%" bgcolor="${COLOR.page}" style="width:100%;background-color:${COLOR.page};">
<tr><td align="center" style="padding:32px 12px;">
<table ${TABLE} width="600" style="width:100%;max-width:600px;">
<tr><td align="center" style="padding:0 0 24px;">
<table ${TABLE}><tr><td bgcolor="${COLOR.text}" style="padding:8px 22px;border-radius:999px;background-color:${COLOR.text};${FONT}font-size:18px;font-weight:800;line-height:1.3;color:${COLOR.line};">rudolpho-chat</td></tr></table>
</td></tr>
<tr><td bgcolor="${COLOR.card}" style="border:1px solid ${COLOR.line};border-radius:20px;overflow:hidden;background-color:${COLOR.card};">
<table ${TABLE} width="100%" style="width:100%;">
<tr><td height="6" bgcolor="${COLOR.pink}" style="height:6px;line-height:6px;font-size:0;border-radius:20px 20px 0 0;background-color:${COLOR.pink};background-image:linear-gradient(90deg,${COLOR.pink},${COLOR.blue},${COLOR.text});">&nbsp;</td></tr>
<tr><td style="padding:32px;">
<table ${TABLE} align="center" style="margin:0 auto 20px;"><tr><td width="64" height="64" align="center" valign="middle" bgcolor="${COLOR.pink}" style="width:64px;height:64px;border-radius:32px;background-color:${COLOR.pink};${FONT}font-size:28px;font-weight:800;line-height:64px;color:${COLOR.line};">${initial}</td></tr></table>
<h1 style="margin:0 0 24px;${FONT}font-size:26px;font-weight:800;line-height:1.3;text-align:center;color:${COLOR.pink};word-break:break-word;">${html(stageTexts.title)}</h1>
${paragraph(html(texts.greeting))}
${paragraph(html(stageTexts.body))}
${paragraph(html(stageTexts.hint), '0 0 24px')}
<table ${TABLE} width="100%" style="width:100%;"><tr><td bgcolor="${COLOR.page}" style="padding:20px;border-radius:14px;background-color:${COLOR.page};">
<table ${TABLE} width="100%" style="width:100%;"><tr>
<td align="left" style="${FONT}font-size:14px;line-height:1.4;color:${COLOR.blue};">${html(texts.creditsLabel)}</td>
<td align="right" style="padding-left:12px;${FONT}font-size:16px;font-weight:700;line-height:1.4;color:${COLOR.white};">${html(texts.creditsValue)}</td>
</tr></table>
<table ${TABLE} width="100%" style="width:100%;margin:12px 0;border-radius:4px;overflow:hidden;"><tr>${meterCell(percent, COLOR.pink)}${meterCell(100 - percent, COLOR.line)}</tr></table>
<p style="margin:0;${FONT}font-size:14px;line-height:1.5;color:${COLOR.text};">${html(texts.renewal)}</p>
</td></tr></table>
<table ${TABLE} align="center" style="margin:28px auto;"><tr><td align="center" bgcolor="${COLOR.pink}" style="border-radius:999px;background-color:${COLOR.pink};"><a href="${button.href}" style="display:inline-block;padding:14px 32px;${FONT}font-size:16px;font-weight:800;line-height:1.3;text-align:center;text-decoration:none;color:${COLOR.line};">${button.label}</a></td></tr></table>
${paragraph(`${html(texts.signoff)}<br>${html(texts.team)}`, '0')}
</td></tr>
</table>
</td></tr>
<tr><td align="center" style="padding:24px 16px 0;${FONT}font-size:12px;line-height:1.6;color:${COLOR.blue};">
${html(texts.reason)}<br>
${footerLink('/impressum', html(texts.imprint))} &nbsp;·&nbsp; ${footerLink('/privacy-new', html(texts.privacy))}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`,
  };
}
