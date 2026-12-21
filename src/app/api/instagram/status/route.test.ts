import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { GET } from './route';

test('authenticated Instagram status query failure records a safe cause and does not report disconnected', async () => {
  const previous = {
    POSTGRES_URL: process.env.POSTGRES_URL,
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  };
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const errors: unknown[][] = [];
  process.env.POSTGRES_URL = 'postgresql://test:test@127.0.0.1:1/test?connect_timeout=1';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://auth-test.example.com';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
  globalThis.fetch = async (input) => {
    assert.match(String(input), /\/auth\/v1\/user$/);
    return Response.json({ id: '00000000-0000-4000-8000-000000000001', app_metadata: {}, user_metadata: {}, aud: 'authenticated', created_at: '2026-01-01T00:00:00Z' });
  };
  console.error = (...args) => { errors.push(args); };
  try {
    const request = new NextRequest('https://example.test/api/instagram/status', {
      headers: { authorization: 'Bearer test-bearer-secret' },
    });
    await assert.rejects(GET(request));
    const events = errors.filter(([label]) => label === '[instagram-status]');
    assert.equal(events.length, 1);
    assert.match(JSON.stringify(events), /ECONNREFUSED/);
    assert.ok(!JSON.stringify(errors).includes('test-bearer-secret'));
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
