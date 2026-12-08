import test from 'node:test';
import assert from 'node:assert/strict';
import { createServerClient } from '@supabase/ssr';
import { NextRequest } from 'next/server';
import { GET } from './route';

// A server-side exchange without browser-readable auth cookies sends users back to /.
test('OAuth code exchange persists a session for the browser dashboard', async () => {
  const previous = {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    key: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    site: process.env.NEXT_PUBLIC_SITE_URL,
    db: process.env.POSTGRES_URL,
  };
  const originalFetch = globalThis.fetch;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://auth-test.example.com';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
  process.env.NEXT_PUBLIC_SITE_URL = 'https://rudolpho-chat.de';
  delete process.env.POSTGRES_URL;
  try {
    const jar = new Map<string, string>();
    const client = createServerClient('https://auth-test.example.com', 'test-anon-key', {
      cookies: {
        getAll: () => [...jar].map(([name, value]) => ({ name, value })),
        setAll: (cookies) => cookies.forEach(({ name, value }) => jar.set(name, value)),
      },
    });
    await client.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: 'https://rudolpho-chat.de/api/auth/callback' },
    });
    assert.ok([...jar.keys()].some((name) => name.endsWith('-code-verifier')));

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      assert.match(url, /\/auth\/v1\/token\?grant_type=pkce$/);
      const body = JSON.parse(String(init?.body)) as { auth_code: string; code_verifier: string };
      assert.equal(body.auth_code, 'sample-code');
      assert.ok(body.code_verifier);
      return Response.json({
        access_token: 'sample-access-token',
        refresh_token: 'sample-refresh-token',
        token_type: 'bearer',
        expires_in: 3600,
        user: { id: '', app_metadata: {}, user_metadata: {}, aud: 'authenticated', created_at: '2026-01-01T00:00:00Z' },
      });
    };
    const request = new NextRequest('https://rudolpho-chat.de/api/auth/callback?code=sample-code', {
      headers: { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') },
    });
    const response = await GET(request);
    assert.equal(response.status, 307);
    assert.equal(new URL(response.headers.get('location')!).pathname, '/dashboard');
    assert.ok(response.cookies.getAll().some(({ name }) => name.endsWith('-auth-token')),
      'callback must set a browser session cookie');
    const browserCookies = response.cookies.getAll().map(({ name, value }) => ({ name, value }));
    const nextPage = createServerClient('https://auth-test.example.com', 'test-anon-key', {
      cookies: { getAll: () => browserCookies, setAll: () => {} },
    });
    const { data: nextPageSession } = await nextPage.auth.getSession();
    assert.equal(nextPageSession.session?.access_token, 'sample-access-token');
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries({
      NEXT_PUBLIC_SUPABASE_URL: previous.url,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: previous.key,
      NEXT_PUBLIC_SITE_URL: previous.site,
      POSTGRES_URL: previous.db,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
