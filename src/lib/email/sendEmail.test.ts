import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { sendEmail } from './sendEmail';

const input = { to: 'a@example.com', subject: 'S', html: '<p>H</p>', idempotencyKey: 'k1' };

type Call = { url: string; headers: Headers; body: Record<string, unknown> };

function setEnv(t: TestContext, name: string, value: string | undefined) {
  const previous = process.env[name];
  const apply = (next: string | undefined) => {
    if (next === undefined) delete process.env[name];
    else process.env[name] = next;
  };
  apply(value);
  t.after(() => apply(previous));
}

function setup(t: TestContext, responses: Array<{ status: number; body?: unknown }>) {
  setEnv(t, 'RESEND_API_KEY', 're_test');
  setEnv(t, 'SENDER_EMAIL', 'noreply@rudolpho-chat.de');
  const calls: Call[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const response = responses[calls.length];
    calls.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    assert.ok(response, 'unexpected request');
    const body = typeof response.body === 'string' ? response.body : JSON.stringify(response.body ?? {});
    return new Response(body, { status: response.status });
  });
  const warn = t.mock.method(console, 'warn', () => {});
  const error = t.mock.method(console, 'error', () => {});
  const logged = () => inspect([...warn.mock.calls, ...error.mock.calls].map((call) => call.arguments), { depth: null });
  return { calls, warn, logged };
}

const domainRejected = { status: 403, body: { name: 'validation_error', message: 'domain is not verified' } };

test('sends from info@rudolpho-ai.de', async (t) => {
  const { calls } = setup(t, [{ status: 200 }]);
  assert.deepEqual(await sendEmail(input), { kind: 'accepted' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.resend.com/emails');
  assert.deepEqual(calls[0]!.body, {
    from: 'rudolpho-chat <info@rudolpho-ai.de>',
    to: 'a@example.com',
    reply_to: 'info@rudolpho-ai.de',
    subject: 'S',
    html: '<p>H</p>',
  });
  assert.equal(calls[0]!.headers.get('Authorization'), 'Bearer re_test');
  assert.equal(calls[0]!.headers.get('Idempotency-Key'), 'k1');
});

test('falls back to SENDER_EMAIL when the domain is rejected', async (t) => {
  const { calls, warn } = setup(t, [domainRejected, { status: 200 }]);
  const callsAtFallback: number[] = [];
  const result = await sendEmail({
    ...input,
    beforeFallback: async () => {
      callsAtFallback.push(calls.length);
    },
  });
  assert.deepEqual(result, { kind: 'accepted' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.body.from, 'rudolpho-chat <noreply@rudolpho-chat.de>');
  assert.equal(calls[1]!.body.reply_to, 'info@rudolpho-ai.de');
  assert.equal(calls[1]!.headers.get('Idempotency-Key'), 'k1:fallback');
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(callsAtFallback, [1]);
});

test('firstSender fallback starts with SENDER_EMAIL', async (t) => {
  const { calls } = setup(t, [{ status: 200 }]);
  assert.deepEqual(await sendEmail({ ...input, firstSender: 'fallback' }), { kind: 'accepted' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.body.from, 'rudolpho-chat <noreply@rudolpho-chat.de>');
  assert.equal(calls[0]!.headers.get('Idempotency-Key'), 'k1:fallback');
});

test('403 without a different SENDER_EMAIL is rejected', async (t) => {
  const { calls } = setup(t, [domainRejected, domainRejected]);
  delete process.env.SENDER_EMAIL;
  assert.equal((await sendEmail(input)).kind, 'rejected');
  assert.equal(calls.length, 1);
  process.env.SENDER_EMAIL = 'info@rudolpho-ai.de';
  assert.equal((await sendEmail(input)).kind, 'rejected');
  assert.equal(calls.length, 2);
});

test('403 for both senders is rejected', async (t) => {
  const { calls } = setup(t, [domainRejected, domainRejected]);
  assert.equal((await sendEmail(input)).kind, 'rejected');
  assert.equal(calls.length, 2);
});

test('a key already used with other content counts as accepted', async (t) => {
  setup(t, [{ status: 409, body: { name: 'invalid_idempotent_request' } }]);
  assert.deepEqual(await sendEmail(input), { kind: 'accepted' });
});

test('a concurrent request with the same key is unknown', async (t) => {
  setup(t, [{ status: 409, body: { name: 'concurrent_idempotent_requests' } }]);
  assert.equal((await sendEmail(input)).kind, 'unknown');
});

test('500 is unknown, 429 and 503 are rejected', async (t) => {
  const { calls } = setup(t, [
    { status: 500, body: '<html>oops' },
    { status: 429, body: { name: 'daily_quota_exceeded' } },
    { status: 503, body: { name: 'service_unavailable' } },
  ]);
  assert.deepEqual(await sendEmail(input), { kind: 'unknown', reason: 'http 500 unknown_error' });
  assert.deepEqual(await sendEmail(input), { kind: 'rejected', reason: 'http 429 daily_quota_exceeded' });
  assert.deepEqual(await sendEmail(input), { kind: 'rejected', reason: 'http 503 service_unavailable' });
  assert.equal(calls.length, 3);
});

test('a request without an answer ends after 10 seconds', async (t) => {
  setup(t, []);
  const controller = new AbortController();
  const timeouts: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    timeouts.push(ms);
    return controller.signal;
  });
  let requests = 0;
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    requests += 1;
    return new Promise((_resolve, reject) => {
      const signal = init.signal!;
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  });
  const pending = sendEmail(input);
  controller.abort(new DOMException('timed out', 'TimeoutError'));
  assert.deepEqual(await pending, { kind: 'unknown', reason: 'timeout' });
  assert.deepEqual(timeouts, [10_000]);
  assert.equal(requests, 1);

  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('fetch failed');
  });
  assert.deepEqual(await sendEmail(input), { kind: 'unknown', reason: 'network' });
});

test('is rejected without RESEND_API_KEY', async (t) => {
  const { calls } = setup(t, []);
  delete process.env.RESEND_API_KEY;
  assert.deepEqual(await sendEmail(input), { kind: 'rejected', reason: 'RESEND_API_KEY missing' });
  assert.equal(calls.length, 0);
});

test('provider texts are not passed on', async (t) => {
  const leaky = {
    status: 403,
    body: { name: 'validation_error', message: 'only to owner@example.com <p>H</p> re_secret' },
  };
  const { logged } = setup(t, [leaky, leaky, { status: 422, body: { name: 'Bad owner@example.com' } }]);
  const first = await sendEmail(input);
  const second = await sendEmail(input);
  assert.deepEqual(second, { kind: 'rejected', reason: 'http 422 unknown_error' });
  const output = JSON.stringify([first, second]) + logged();
  for (const secret of ['owner@example.com', 'a@example.com', '<p>H</p>', 're_secret', 're_test']) {
    assert.ok(!output.includes(secret), `leaks ${secret}`);
  }
});
