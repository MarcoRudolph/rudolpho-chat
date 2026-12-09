import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeInstagramWebhookSignature,
  resolveInstagramAppSecret,
  verifyInstagramWebhookSignature,
} from './webhookSignature';

const body = JSON.stringify({ object: 'instagram', entry: [{ id: '1' }] });
const secret = 'app-secret';

test('accepts a valid sha256 signature', async () => {
  const header = await computeInstagramWebhookSignature(body, secret);
  assert.deepEqual(await verifyInstagramWebhookSignature(body, header, secret), { ok: true });
});

test('rejects a missing signature header', async () => {
  assert.deepEqual(await verifyInstagramWebhookSignature(body, null, secret), {
    ok: false,
    reason: 'missing_signature',
  });
});

test('rejects when no app secret is configured, even with a header', async () => {
  const header = await computeInstagramWebhookSignature(body, secret);
  assert.deepEqual(await verifyInstagramWebhookSignature(body, header, null), {
    ok: false,
    reason: 'missing_app_secret',
  });
  assert.equal(resolveInstagramAppSecret({}), null);
  assert.equal(resolveInstagramAppSecret({ META_APP_SECRET: 'x' }), 'x');
});

test('rejects a signature made with another secret', async () => {
  const header = await computeInstagramWebhookSignature(body, 'other-secret');
  assert.deepEqual(await verifyInstagramWebhookSignature(body, header, secret), {
    ok: false,
    reason: 'invalid_signature',
  });
});

test('rejects a valid signature over a tampered body', async () => {
  const header = await computeInstagramWebhookSignature(body, secret);
  const result = await verifyInstagramWebhookSignature(`${body} `, header, secret);
  assert.equal(result.ok, false);
});

test('rejects malformed headers', async () => {
  for (const header of ['sha1=abcd', 'sha256=', 'sha256=zz', 'sha256=abc', 'garbage']) {
    const result = await verifyInstagramWebhookSignature(body, header, secret);
    assert.deepEqual(result, { ok: false, reason: 'malformed_signature' }, header);
  }
});
