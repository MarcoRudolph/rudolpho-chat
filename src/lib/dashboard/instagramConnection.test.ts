import assert from 'node:assert/strict';
import test from 'node:test';
import {
  instagramStorageKey,
  LEGACY_INSTAGRAM_KEY,
  resolveInstagramConnection,
} from './instagramConnection';

test('storage key is per user', () => {
  assert.equal(instagramStorageKey('u1'), 'instagramConnected:u1');
  assert.notEqual(instagramStorageKey('u1'), instagramStorageKey('u2'));
  assert.equal(LEGACY_INSTAGRAM_KEY, 'instagramConnected');
});

test('OAuth success is only a hint until the server confirms the connection', () => {
  assert.deepEqual(
    resolveInstagramConnection({ param: 'true', stored: null, legacy: null }),
    { connected: false, store: 'true', consumeParams: true, removeLegacy: false },
  );
});

test('param false removes stored', () => {
  assert.deepEqual(
    resolveInstagramConnection({ param: 'false', stored: 'true', legacy: null }),
    { connected: false, store: 'remove', consumeParams: true, removeLegacy: false },
  );
});

test('a stored hint cannot mark the dashboard connected without a server response', () => {
  assert.deepEqual(
    resolveInstagramConnection({ param: null, stored: 'true', legacy: null }),
    { connected: false, store: 'keep', consumeParams: false, removeLegacy: false },
  );
});

test('legacy adopted when nothing stored', () => {
  assert.deepEqual(
    resolveInstagramConnection({ param: null, stored: null, legacy: 'true' }),
    { connected: false, store: 'true', consumeParams: false, removeLegacy: true },
  );
});

test('nothing anywhere is disconnected', () => {
  const r = resolveInstagramConnection({ param: null, stored: null, legacy: null });
  assert.equal(r.connected, false);
  assert.equal(r.removeLegacy, false);
});

test('user switch: other user has no stored value, so not connected', () => {
  // user A stored 'true' under their key; user B's key reads null
  assert.notEqual(instagramStorageKey('A'), instagramStorageKey('B'));
  const b = resolveInstagramConnection({ param: null, stored: null, legacy: null });
  assert.equal(b.connected, false);
});

test('removeLegacy true iff legacy !== null', () => {
  assert.equal(resolveInstagramConnection({ param: null, stored: 'true', legacy: 'false' }).removeLegacy, true);
  assert.equal(resolveInstagramConnection({ param: null, stored: 'true', legacy: null }).removeLegacy, false);
});
