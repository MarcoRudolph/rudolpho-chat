import test from 'node:test';
import assert from 'node:assert/strict';
import { createServerClient } from '@supabase/ssr';
import * as serverConfig from './serverConfig';

type Resolver = (
  buildTime: { url?: string; anonKey?: string },
  readRuntime: (name: string) => string | undefined
) => { url: string; anonKey: string } | null;

const resolve = (serverConfig as unknown as { resolveSupabaseServerConfig?: Resolver })
  .resolveSupabaseServerConfig;

const BROWSER_URL = 'https://new-project.example.com';
const STALE_RUNTIME_URL = 'https://old-project.example.com';

// The browser bundle gets NEXT_PUBLIC_* inlined at build time. If the Worker's runtime variables
// drift (e.g. only the build variables were updated), the server must still talk to the project
// the browser started PKCE with; otherwise the callback cannot find the code verifier cookie.
test('server Supabase config follows the build-time (browser) config when runtime vars drift', () => {
  assert.equal(typeof resolve, 'function', 'resolveSupabaseServerConfig must be exported');
  const runtime: Record<string, string> = {
    NEXT_PUBLIC_SUPABASE_URL: STALE_RUNTIME_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'stale-runtime-key',
  };
  const config = resolve!({ url: BROWSER_URL, anonKey: 'browser-key' }, (name) => runtime[name]);
  assert.deepEqual(config, { url: BROWSER_URL, anonKey: 'browser-key' });
});

test('server Supabase config falls back to runtime vars when nothing was inlined at build time', () => {
  assert.equal(typeof resolve, 'function', 'resolveSupabaseServerConfig must be exported');
  const runtime: Record<string, string> = {
    SUPABASE_URL: STALE_RUNTIME_URL,
    SUPABASE_ANON_KEY: 'runtime-key',
  };
  // A partial build-time pair must not be mixed with a runtime value from another project.
  const config = resolve!({ url: BROWSER_URL, anonKey: undefined }, (name) => runtime[name]);
  assert.deepEqual(config, { url: STALE_RUNTIME_URL, anonKey: 'runtime-key' });
  assert.equal(resolve!({}, () => undefined), null);
});

// Mechanism behind the production symptom: the auth cookie name is derived from the Supabase URL
// host, so a server using a different URL than the browser sees neither verifier nor session.
test('a PKCE verifier stored for one Supabase URL is invisible to a client for another URL', async () => {
  const jar = new Map<string, string>();
  const cookies = {
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    setAll: (items: Array<{ name: string; value: string }>) =>
      items.forEach(({ name, value }) => jar.set(name, value)),
  };
  const browser = createServerClient(BROWSER_URL, 'browser-key', { cookies });
  await browser.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: 'https://rudolpho-chat.de/api/auth/callback' },
  });
  assert.deepEqual([...jar.keys()], ['sb-new-project-auth-token-code-verifier']);

  const originalFetch = globalThis.fetch;
  let verifierSent: string | undefined;
  globalThis.fetch = async (_input, init) => {
    verifierSent = (JSON.parse(String(init?.body)) as { code_verifier?: string }).code_verifier;
    return Response.json({ error: 'invalid_request' }, { status: 400 });
  };
  try {
    const server = createServerClient(STALE_RUNTIME_URL, 'stale-runtime-key', { cookies });
    const { data, error } = await server.auth.exchangeCodeForSession('sample-code');
    assert.ok(error, 'exchange must fail without the verifier');
    assert.equal(data.session, null);
    assert.ok(!verifierSent, 'no verifier is available under the other project cookie name');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
