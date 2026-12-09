import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type MessageLike, scanForOutgoingMessage } from './outgoingMessageScan';

const SINCE = 1_700_000_000;
const TEXT = 'Thanks, I will check and get back to you.';

async function* feed(messages: MessageLike[]): AsyncGenerator<MessageLike> {
  for (const m of messages) yield m;
}

function noise(count: number, startId = 1): MessageLike[] {
  return Array.from({ length: count }, (_, i) => ({
    id: startId + i,
    out: i % 2 === 0,
    message: `other message ${i}`,
    date: SINCE + i,
  }));
}

test('finds a reply that is older than the newest 50 messages', async () => {
  const target: MessageLike = { id: 500, out: true, message: TEXT, date: SINCE + 5, replyTo: { replyToMsgId: 42 } };
  const msgs = [...noise(5), target, ...noise(300, 600)];
  const res = await scanForOutgoingMessage(feed(msgs), { expectedText: TEXT, sinceEpochSec: SINCE, replyToMsgId: 42 });
  assert.deepEqual(res, { kind: 'found', messageId: 500 });
});

test('answers not_found only after a complete scan', async () => {
  const res = await scanForOutgoingMessage(feed(noise(300)), { expectedText: TEXT, sinceEpochSec: SINCE });
  assert.deepEqual(res, { kind: 'not_found', scanned: 300 });
});

test('answers truncated (not not_found) when the cap is hit', async () => {
  const res = await scanForOutgoingMessage(feed(noise(2001)), { expectedText: TEXT, sinceEpochSec: SINCE });
  assert.deepEqual(res, { kind: 'truncated', scanned: 2000 });
});

test('exactly the cap with nothing after it is a complete scan', async () => {
  const res = await scanForOutgoingMessage(feed(noise(2000)), { expectedText: TEXT, sinceEpochSec: SINCE });
  assert.deepEqual(res, { kind: 'not_found', scanned: 2000 });
});

test('ignores incoming, too-old and wrong-reply messages with the same text', async () => {
  const msgs: MessageLike[] = [
    { id: 1, out: false, message: TEXT, date: SINCE + 1, replyTo: { replyToMsgId: 42 } },
    { id: 2, out: true, message: TEXT, date: SINCE - 1, replyTo: { replyToMsgId: 42 } },
    { id: 3, out: true, message: TEXT, date: SINCE + 2, replyTo: { replyToMsgId: 41 } },
  ];
  const res = await scanForOutgoingMessage(feed(msgs), { expectedText: TEXT, sinceEpochSec: SINCE, replyToMsgId: 42 });
  assert.equal(res.kind, 'not_found');
});

test('matches despite surrounding whitespace that Telegram trims', async () => {
  const msgs: MessageLike[] = [{ id: 7, out: true, message: TEXT, date: SINCE }];
  const res = await scanForOutgoingMessage(feed(msgs), { expectedText: `  ${TEXT}\n`, sinceEpochSec: SINCE });
  assert.deepEqual(res, { kind: 'found', messageId: 7 });
});
