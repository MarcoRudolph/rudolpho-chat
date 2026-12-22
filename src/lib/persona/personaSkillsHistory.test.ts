import assert from 'node:assert/strict';
import test from 'node:test';
import { buildChatHistory, type HistoryRow } from './personaSkills';

const NOW = new Date('2026-12-22T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

/** Row `index` is `ageDays` old; even rows are incoming, odd rows outgoing. */
function row(index: number, ageDays: number, text: string | null = `m${index}`, direction?: string): HistoryRow {
  return {
    platformMessageId: `id-${index}`,
    direction: direction ?? (index % 2 === 0 ? 'incoming' : 'outgoing'),
    messageText: text,
    sentAt: new Date(NOW.getTime() - ageDays * DAY - index * 1000),
  };
}
const contents = (items: Array<{ content: string }>) => items.map((item) => item.content);
const on = (rows: HistoryRow[], excludeMessageId = 'none') =>
  buildChatHistory(rows, { excludeMessageId, conversationContext: true, now: NOW });
const off = (rows: HistoryRow[], excludeMessageId = 'none') =>
  buildChatHistory(rows, { excludeMessageId, conversationContext: false, now: NOW });

/** What dmPipeline.ts and telegramPipeline.ts did before this change, given their 20 newest rows. */
function legacyHistory(rows: HistoryRow[], excludeMessageId: string) {
  return rows
    .filter(
      (r) =>
        r.platformMessageId !== excludeMessageId &&
        typeof r.messageText === 'string' &&
        r.messageText.trim().length > 0 &&
        (r.direction === 'incoming' || r.direction === 'outgoing')
    )
    .reverse()
    .map((r) => ({ role: r.direction === 'incoming' ? 'user' : 'assistant', content: r.messageText as string }));
}

test('AC2: without conversation_context the history is what the pipelines built before', () => {
  const rows = [
    row(0, 0),
    row(1, 0, '   '),
    row(2, 0, null),
    row(3, 0, 'kept', 'unknown'),
    ...Array.from({ length: 26 }, (_, i) => row(i + 4, 1)),
  ];
  const result = off(rows, 'id-0');
  assert.deepEqual(result, legacyHistory(rows.slice(0, 20), 'id-0'));
  assert.equal(result.length, 16);
  assert.deepEqual(result.at(0), { role: 'assistant', content: 'm19' });
  assert.deepEqual(result.at(-1), { role: 'user', content: 'm4' });
});

test('with conversation_context every message of the last 14 days is used', () => {
  const rows = Array.from({ length: 60 }, (_, i) => row(i, i < 40 ? 13 : 15));
  const result = on(rows);
  assert.equal(result.length, 40);
  assert.equal(result.at(0)?.content, 'm39');
  assert.equal(result.at(-1)?.content, 'm0');
});

test('a row sent exactly 14 days ago is inside the window, one millisecond more is not', () => {
  const edge: HistoryRow = { ...row(20, 0, 'edge'), sentAt: new Date(NOW.getTime() - 14 * DAY) };
  const old: HistoryRow = { ...row(21, 0, 'old'), sentAt: new Date(NOW.getTime() - 14 * DAY - 1) };
  const result = on([...Array.from({ length: 20 }, (_, i) => row(i, 1)), edge, old]);
  assert.equal(result.length, 21);
  assert.equal(result.at(0)?.content, 'edge');
});

test('review focus 2: an old thread keeps its 20 newest messages with the skill on', () => {
  const rows = Array.from({ length: 30 }, (_, i) => row(i, 30));
  assert.deepEqual(on(rows), off(rows));
  assert.equal(on(rows).length, 20);
});

test('review focus 3: the character budget ends the history without a gap', () => {
  const rows = Array.from({ length: 40 }, (_, i) => row(i, 1, i === 25 ? 'x'.repeat(12_000) : `m${i}`));
  assert.deepEqual(contents(on(rows)), Array.from({ length: 25 }, (_, i) => `m${24 - i}`));
});

test('the budget is 12,000 characters of history text, inclusive', () => {
  const newest = Array.from({ length: 20 }, (_, i) => row(i, 1, 'a'));
  const fits = on([...newest, row(20, 1, 'b'.repeat(11_980)), row(21, 1, 'c')]);
  assert.equal(fits.length, 21, 'exactly 12,000 characters still fit; the next row does not');
  const tooLong = on([...newest, row(20, 1, 'b'.repeat(11_981)), row(21, 1, 'c')]);
  assert.equal(tooLong.length, 20, 'the walk stops at the first usable row that does not fit');
});

test('review focus 3: the 20 newest messages are never dropped by the budget', () => {
  const rows = Array.from({ length: 30 }, (_, i) => row(i, 1, 'y'.repeat(1_000)));
  assert.equal(on(rows).length, 20);
});

test('A2: the history with the skill on always contains the history with the skill off', () => {
  const rows = Array.from({ length: 100 }, (_, i) => row(i, i / 5));
  const withSkill = contents(on(rows, 'id-0'));
  const without = contents(off(rows, 'id-0'));
  assert.deepEqual(withSkill.slice(-without.length), without);
  assert.ok(withSkill.length > without.length);
});

test('unusable rows inside the 14-day window are dropped', () => {
  const rows = [
    ...Array.from({ length: 20 }, (_, i) => row(i, 1)),
    row(20, 2, '  '),
    row(21, 2, 'side', 'unknown'),
    row(22, 2, 'older'),
  ];
  const result = on(rows);
  assert.equal(result.length, 21);
  assert.equal(result.at(0)?.content, 'older');
});

test('AC3: a long unusable row neither uses the budget nor ends the history', () => {
  const unusableRows = [
    row(20, 2, 'x'.repeat(12_000), 'unknown'),
    row(20, 2, ' '.repeat(12_000)),
    row(20, 2, null),
  ];
  for (const unusable of unusableRows) {
    const rows = [...Array.from({ length: 20 }, (_, i) => row(i, 1, 'a')), unusable, row(21, 2, 'older')];
    const result = on(rows);
    assert.equal(result.length, 21);
    assert.equal(result.at(0)?.content, 'older');
  }
});

test('AC3: the current message, however long, does not count against the budget', () => {
  const rows = [row(0, 0, 'x'.repeat(12_000)), ...Array.from({ length: 29 }, (_, i) => row(i + 1, 1))];
  const result = on(rows, 'id-0');
  assert.equal(result.length, 29);
  assert.equal(result.at(0)?.content, 'm29');
  assert.equal(result.at(-1)?.content, 'm1');
});

test('AC3: the current message beyond the newest 20 rows is skipped, not a stop', () => {
  const rows = [
    ...Array.from({ length: 20 }, (_, i) => row(i, 1)),
    row(20, 1, 'x'.repeat(12_000)),
    row(21, 1, 'older'),
  ];
  const result = on(rows, 'id-20');
  assert.equal(result.length, 21);
  assert.equal(result.at(0)?.content, 'older');
});

test('AC3: buildChatHistory itself looks at the newest 100 rows at most', () => {
  for (const count of [100, 101, 150]) {
    const rows = Array.from({ length: count }, (_, i) => row(i, 0));
    const withSkill = on(rows);
    assert.equal(withSkill.length, 100);
    assert.equal(withSkill.at(0)?.content, 'm99');
    assert.equal(withSkill.at(-1)?.content, 'm0');
    const without = off(rows);
    assert.deepEqual(without, legacyHistory(rows.slice(0, 20), 'none'));
    assert.equal(without.length, 20);
  }
});

test('an empty thread gives an empty history', () => {
  assert.deepEqual(on([]), []);
  assert.deepEqual(off([]), []);
});
