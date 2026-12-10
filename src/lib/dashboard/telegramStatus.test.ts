import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canRequestTelegramCode,
  fetchTelegramStatus,
  startTelegramStatusLoad,
  type StatusFetcher,
  type TelegramStatus,
} from './telegramStatus';

const respond =
  (ok: boolean, body: unknown): StatusFetcher =>
  async () => ({ ok, json: async () => body });

test('connected / disconnected', async () => {
  assert.equal(await fetchTelegramStatus(respond(true, { connected: true }), 'u'), 'connected');
  assert.equal(await fetchTelegramStatus(respond(true, { connected: false }), 'u'), 'disconnected');
});

test('error cases', async () => {
  assert.equal(await fetchTelegramStatus(respond(false, { connected: true }), 'u'), 'error');
  assert.equal(
    await fetchTelegramStatus(async () => { throw new Error('net'); }, 'u'),
    'error',
  );
  assert.equal(
    await fetchTelegramStatus(
      async () => ({ ok: true, json: async () => { throw new Error('bad json'); } }),
      'u',
    ),
    'error',
  );
  assert.equal(await fetchTelegramStatus(respond(true, {}), 'u'), 'error');
  assert.equal(await fetchTelegramStatus(respond(true, { connected: 'yes' }), 'u'), 'error');
  assert.equal(await fetchTelegramStatus(respond(true, null), 'u'), 'error');
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test('startTelegramStatusLoad delivers delayed success once', async () => {
  const d = deferred<{ ok: boolean; json(): Promise<unknown> }>();
  const calls: string[] = [];
  startTelegramStatusLoad(() => d.promise, 'u', (s) => calls.push(s));
  assert.deepEqual(calls, []);
  d.resolve({ ok: true, json: async () => ({ connected: true }) });
  await tick();
  assert.deepEqual(calls, ['connected']);
});

test('startTelegramStatusLoad reports 503 and rejection as error', async () => {
  const calls: string[] = [];
  startTelegramStatusLoad(respond(false, {}), 'u', (s) => calls.push(s));
  startTelegramStatusLoad(async () => { throw new Error('x'); }, 'u', (s) => calls.push(s));
  await tick();
  assert.deepEqual(calls, ['error', 'error']);
});

test('cancel before resolution never calls set', async () => {
  const d = deferred<{ ok: boolean; json(): Promise<unknown> }>();
  const calls: string[] = [];
  const cancel = startTelegramStatusLoad(() => d.promise, 'u', (s) => calls.push(s));
  cancel();
  d.resolve({ ok: true, json: async () => ({ connected: true }) });
  await tick();
  assert.deepEqual(calls, []);
});

test('canRequestTelegramCode only for disconnected', () => {
  const all: TelegramStatus[] = ['loading', 'error', 'connected', 'disconnected'];
  for (const s of all) assert.equal(canRequestTelegramCode(s), s === 'disconnected');
});
