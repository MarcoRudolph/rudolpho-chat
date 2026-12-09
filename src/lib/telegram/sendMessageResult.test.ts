import assert from 'node:assert/strict';
import { test } from 'node:test';

import { returnBigInt as bigInt } from 'telegram/Helpers.js';
import { Api } from 'telegram/tl/index.js';
import { RPCError } from 'telegram/errors/index.js';

import { classifyTelegramSendError, extractSentMessageId } from './sendMessageResult';

const RANDOM_ID = '-4611686018427387905';

test('extractSentMessageId: UpdateShortSentMessage carries the id', () => {
  const result = new Api.UpdateShortSentMessage({ id: 77, pts: 1, ptsCount: 1, date: 0, out: true });
  assert.equal(extractSentMessageId(result, RANDOM_ID), 77);
});

test('extractSentMessageId: Updates → UpdateMessageID with matching randomId', () => {
  const result = new Api.Updates({
    updates: [
      new Api.UpdateMessageID({ id: 10, randomId: bigInt('123') }),
      new Api.UpdateMessageID({ id: 11, randomId: bigInt(RANDOM_ID) }),
    ],
    users: [],
    chats: [],
    date: 0,
    seq: 0,
  });
  assert.equal(extractSentMessageId(result, RANDOM_ID), 11);
});

test('extractSentMessageId: UpdatesCombined is handled too', () => {
  const result = new Api.UpdatesCombined({
    updates: [new Api.UpdateMessageID({ id: 12, randomId: bigInt(RANDOM_ID) })],
    users: [],
    chats: [],
    date: 0,
    seqStart: 0,
    seq: 0,
  });
  assert.equal(extractSentMessageId(result, RANDOM_ID), 12);
});

test('extractSentMessageId: no matching randomId throws', () => {
  const result = new Api.Updates({
    updates: [new Api.UpdateMessageID({ id: 10, randomId: bigInt('123') })],
    users: [],
    chats: [],
    date: 0,
    seq: 0,
  });
  assert.throws(() => extractSentMessageId(result, RANDOM_ID), /no UpdateMessageID/);
});

test('extractSentMessageId: unexpected result type throws', () => {
  assert.throws(() => extractSentMessageId(new Api.UpdatesTooLong(), RANDOM_ID), /Unexpected SendMessage result/);
  assert.throws(() => extractSentMessageId(undefined, RANDOM_ID), /Unexpected SendMessage result/);
});

test('classifyTelegramSendError: RANDOM_ID_DUPLICATE is unknown, never refunded or retried', () => {
  const err = new RPCError('RANDOM_ID_DUPLICATE', { className: 'messages.SendMessage' } as never, 400);
  const result = classifyTelegramSendError(err);
  assert.equal(result.kind, 'unknown');
});

test('classifyTelegramSendError: RPC errors with a code are rejections', () => {
  const flood = classifyTelegramSendError(new RPCError('FLOOD_WAIT_30', { className: 'x' } as never, 420));
  assert.deepEqual([flood.kind, flood.kind === 'rejected' && flood.retryable], ['rejected', true]);
  const server = classifyTelegramSendError(new RPCError('INTERNAL', { className: 'x' } as never, 500));
  assert.deepEqual([server.kind, server.kind === 'rejected' && server.retryable], ['rejected', true]);
  const blocked = classifyTelegramSendError(new RPCError('USER_IS_BLOCKED', { className: 'x' } as never, 400));
  assert.deepEqual([blocked.kind, blocked.kind === 'rejected' && blocked.retryable], ['rejected', false]);
});

test('classifyTelegramSendError: errors without a code are unknown', () => {
  assert.equal(classifyTelegramSendError(new Error('socket hang up')).kind, 'unknown');
  assert.equal(classifyTelegramSendError('weird').kind, 'unknown');
});
