import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { OAUTH_NONCE_COOKIE, signOAuthState } from '@/lib/oauth/state';
import { GET } from './route';

test('database lookup failure aborts before Instagram token exchange and cannot create an unowned link', async () => {
  const previous = {
    POSTGRES_URL: process.env.POSTGRES_URL,
    OAUTH_STATE_SECRET: process.env.OAUTH_STATE_SECRET,
    INSTAGRAM_APP_ID: process.env.INSTAGRAM_APP_ID,
    INSTAGRAM_APP_SECRET: process.env.INSTAGRAM_APP_SECRET,
  };
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const originalWarn = console.warn;
  const originalLog = console.log;
  let fetchCount = 0;
  const errors: unknown[][] = [];
  const stages: unknown[][] = [];
  process.env.POSTGRES_URL = 'postgresql://test:test@127.0.0.1:1/test?connect_timeout=1';
  process.env.OAUTH_STATE_SECRET = 'local-test-state-secret';
  process.env.INSTAGRAM_APP_ID = 'local-test-app';
  process.env.INSTAGRAM_APP_SECRET = 'local-test-app-secret';
  globalThis.fetch = async () => {
    fetchCount += 1;
    throw new Error('Instagram must not be called when ownership cannot be checked');
  };
  console.error = (...args) => { errors.push(args); };
  console.log = (...args) => { stages.push(args); };
  console.warn = () => {};
  try {
    const nonce = 'local-test-nonce';
    const state = await signOAuthState({ flow: 'instagram_login', userId: '00000000-0000-4000-8000-000000000001', nonce }, process.env.OAUTH_STATE_SECRET);
    const request = new NextRequest(`https://example.test/api/instagram/callback?code=sample-code&state=${encodeURIComponent(state)}`, {
      headers: { cookie: `${OAUTH_NONCE_COOKIE}=${nonce}` },
    });
    const response = await GET(request);
    const redirect = new URL(response.headers.get('location')!);
    assert.equal(redirect.pathname, '/dashboard');
    assert.equal(redirect.searchParams.get('instagramConnected'), 'false');
    assert.match(redirect.searchParams.get('instagramError') ?? '', /owner|database|link/i);
    assert.equal(fetchCount, 0, 'token exchange and subscription must not run');
    assert.equal(response.cookies.get(OAUTH_NONCE_COOKIE)?.value, '', 'state nonce is consumed on failure');
    assert.ok(errors.length > 0, 'database error must be observable for diagnosis');
    assert.match(JSON.stringify(errors), /ECONNREFUSED/);
    assert.ok(!JSON.stringify(errors).includes('local-test-app-secret'), 'never log OAuth credentials');
    const events = [...stages, ...errors].filter(([label]) => label === '[instagram-link]');
    assert.deepEqual(events.map(([, event]) => (event as { stage: string }).stage), [
      'state_valid', 'owner_validation_failed',
    ]);
    const ids = events.map(([, event]) => (event as { traceId: string }).traceId);
    assert.equal(ids[0], ids[1], 'both events identify the same attempt');
    assert.match(ids[0]!, /^[a-f0-9]{24}$/);
    assert.ok(!JSON.stringify(events).includes(nonce), 'do not log the state nonce');
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
    console.log = originalLog;
    console.warn = originalWarn;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
