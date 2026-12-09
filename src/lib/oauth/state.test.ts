import test from 'node:test';
import assert from 'node:assert/strict';
import { generateOAuthNonce, resolveOAuthStateSecret, signOAuthState, verifyOAuthState } from './state';

const secret = 'state-secret';
const userId = '11111111-1111-1111-1111-111111111111';

async function issue(overrides: { now?: number; ttlSeconds?: number } = {}) {
  const nonce = generateOAuthNonce();
  const state = await signOAuthState({ flow: 'instagram_login', userId, nonce, ...overrides }, secret);
  return { nonce, state };
}

test('round-trips a signed state bound to the issuing nonce', async () => {
  const { nonce, state } = await issue();
  const result = await verifyOAuthState(state, { secret, expectedNonce: nonce });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.payload.userId, userId);
    assert.equal(result.payload.flow, 'instagram_login');
  }
});

test('rejects a forged payload naming another user', async () => {
  const { nonce, state } = await issue();
  const [, signature] = state.split('.');
  const forgedPayload = Buffer.from(
    JSON.stringify({ flow: 'instagram_login', userId: 'victim', nonce, exp: 9_999_999_999 })
  ).toString('base64url');
  const result = await verifyOAuthState(`${forgedPayload}.${signature}`, { secret, expectedNonce: nonce });
  assert.deepEqual(result, { ok: false, reason: 'bad_signature' });
});

test('rejects legacy unsigned base64 state', async () => {
  const legacy = Buffer.from(JSON.stringify({ flow: 'instagram_login', userId: 'victim' })).toString('base64url');
  const result = await verifyOAuthState(legacy, { secret, expectedNonce: 'x' });
  assert.deepEqual(result, { ok: false, reason: 'malformed' });
});

test('rejects state signed with a different secret', async () => {
  const nonce = generateOAuthNonce();
  const state = await signOAuthState({ flow: 'instagram_login', userId, nonce }, 'other-secret');
  const result = await verifyOAuthState(state, { secret, expectedNonce: nonce });
  assert.deepEqual(result, { ok: false, reason: 'bad_signature' });
});

test('rejects expired state', async () => {
  const { nonce, state } = await issue({ now: Date.now() - 20 * 60 * 1000, ttlSeconds: 600 });
  const result = await verifyOAuthState(state, { secret, expectedNonce: nonce });
  assert.deepEqual(result, { ok: false, reason: 'expired' });
});

test('rejects state replayed from another browser (missing or different nonce cookie)', async () => {
  const { state } = await issue();
  assert.deepEqual(await verifyOAuthState(state, { secret, expectedNonce: null }), {
    ok: false,
    reason: 'nonce_mismatch',
  });
  assert.deepEqual(await verifyOAuthState(state, { secret, expectedNonce: generateOAuthNonce() }), {
    ok: false,
    reason: 'nonce_mismatch',
  });
});

test('rejects missing state or secret', async () => {
  assert.deepEqual(await verifyOAuthState(null, { secret, expectedNonce: 'x' }), {
    ok: false,
    reason: 'missing_state',
  });
  const { nonce, state } = await issue();
  assert.deepEqual(await verifyOAuthState(state, { secret: null, expectedNonce: nonce }), {
    ok: false,
    reason: 'missing_secret',
  });
  assert.equal(resolveOAuthStateSecret({}), null);
  assert.equal(resolveOAuthStateSecret({ OAUTH_STATE_SECRET: 'a', INSTAGRAM_APP_SECRET: 'b' }), 'a');
});
