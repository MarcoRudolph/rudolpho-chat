import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { verifyOAuthState, OAUTH_NONCE_COOKIE } from '@/lib/oauth/state';
import { instagramLinkTraceId } from '@/lib/instagram/linkTrace';
import { GET } from './route';

test('OAuth start logs a pseudonymous trace shared with the verified callback state', async () => {
  const previous = {
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    INSTAGRAM_APP_ID: process.env.INSTAGRAM_APP_ID,
    OAUTH_STATE_SECRET: process.env.OAUTH_STATE_SECRET,
  };
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const logs: unknown[][] = [];
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://auth-test.example.com';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
  process.env.INSTAGRAM_APP_ID = 'local-test-app';
  process.env.OAUTH_STATE_SECRET = 'local-test-state-secret';
  globalThis.fetch = async (input) => {
    assert.match(String(input), /\/auth\/v1\/user$/);
    return Response.json({ id: '00000000-0000-4000-8000-000000000001', app_metadata: {}, user_metadata: {}, aud: 'authenticated', created_at: '2026-01-01T00:00:00Z' });
  };
  console.log = (...args) => { logs.push(args); };
  try {
    const response = await GET(new NextRequest('https://example.test/api/instagram/auth', {
      headers: { authorization: 'Bearer test-bearer-secret' },
    }));
    const target = new URL(response.headers.get('location')!);
    const nonce = response.cookies.get(OAUTH_NONCE_COOKIE)?.value;
    assert.ok(nonce);
    const state = await verifyOAuthState(target.searchParams.get('state'), {
      secret: process.env.OAUTH_STATE_SECRET, expectedNonce: nonce,
    });
    assert.equal(state.ok, true);
    const events = logs.filter(([label]) => label === '[instagram-link]');
    assert.equal(events.length, 1);
    const event = events[0]?.[1] as { traceId: string; stage: string };
    assert.equal(event.stage, 'oauth_started');
    assert.equal(event.traceId, await instagramLinkTraceId(nonce));
    assert.match(event.traceId, /^[a-f0-9]{24}$/);
    assert.ok(!JSON.stringify(logs).includes(nonce));
    assert.ok(!JSON.stringify(logs).includes('test-bearer-secret'));
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
