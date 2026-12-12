import assert from 'node:assert/strict';
import test from 'node:test';
import { isInstagramConnectionUsable } from './connectionStatus';

const now = new Date('2026-12-12T09:00:00Z');
const base = { status: 'connected', accessToken: 'token', tokenExpiresAt: null };

test('connected row with a token and no recorded expiry is usable', () => {
  assert.equal(isInstagramConnectionUsable(base, now), true);
});

test('row with a future expiry is usable', () => {
  assert.equal(
    isInstagramConnectionUsable({ ...base, tokenExpiresAt: new Date('2027-01-01T00:00:00Z') }, now),
    true
  );
});

test('row with a past expiry is not usable', () => {
  assert.equal(
    isInstagramConnectionUsable({ ...base, tokenExpiresAt: new Date('2026-03-27T13:00:00Z') }, now),
    false
  );
});

test('row without a token is not usable', () => {
  assert.equal(isInstagramConnectionUsable({ ...base, accessToken: null }, now), false);
  assert.equal(isInstagramConnectionUsable({ ...base, accessToken: '' }, now), false);
});

test('row with a non-connected status is not usable', () => {
  assert.equal(isInstagramConnectionUsable({ ...base, status: 'disconnected' }, now), false);
});
