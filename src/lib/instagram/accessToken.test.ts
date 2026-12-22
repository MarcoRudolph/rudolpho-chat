import assert from 'node:assert/strict';
import test from 'node:test';
import { exchangeForLongLivedToken, refreshLongLivedToken, type TokenResult } from './accessToken';

const token = 'tok|SECRET|value';
const appSecret = 'app-secret-value';

async function withFetch(
  respond: (url: string) => Response,
  run: () => Promise<TokenResult>
): Promise<{ result: TokenResult; url: URL; method: string }> {
  const original = globalThis.fetch;
  const calls: Array<{ url: URL; method: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: new URL(String(input)), method: init?.method ?? 'GET' });
    return respond(String(input));
  }) as typeof fetch;
  try {
    const result = await run();
    assert.equal(calls.length, 1);
    return { result, ...calls[0]! };
  } finally {
    globalThis.fetch = original;
  }
}

const success = () => Response.json({ access_token: 'long', token_type: 'bearer', expires_in: 5183944 });
const expected = { ok: true, accessToken: 'long', expiresInSeconds: 5183944 };

test('exchange sends the documented request and returns the long-lived token', async () => {
  const { result, url, method } = await withFetch(success, () => exchangeForLongLivedToken(token, appSecret));
  assert.deepEqual(result, expected);
  assert.equal(method, 'GET');
  assert.equal(url.origin + url.pathname, 'https://graph.instagram.com/access_token');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    grant_type: 'ig_exchange_token',
    client_secret: appSecret,
    access_token: token,
  });
});

test('refresh sends the documented request and returns the renewed token', async () => {
  const { result, url, method } = await withFetch(success, () => refreshLongLivedToken(token));
  assert.deepEqual(result, expected);
  assert.equal(method, 'GET');
  assert.equal(url.origin + url.pathname, 'https://graph.instagram.com/refresh_access_token');
  assert.deepEqual(Object.fromEntries(url.searchParams), { grant_type: 'ig_refresh_token', access_token: token });
});

const failures: Array<{ name: string; respond: (url: string) => Response; expected: TokenResult }> = [
  {
    name: 'HTTP 400 whose message quotes the token',
    respond: () => Response.json({ error: { message: 'bad ' + token, code: 190 } }, { status: 400 }),
    expected: { ok: false, status: 400, apiErrorCode: 190 },
  },
  {
    name: '200 without expires_in',
    respond: () => Response.json({ access_token: 'long' }),
    expected: { ok: false, status: 200 },
  },
  {
    name: '200 with an empty access_token',
    respond: () => Response.json({ access_token: '', expires_in: 5183944 }),
    expected: { ok: false, status: 200 },
  },
  {
    name: '200 with a lifetime of 0',
    respond: () => Response.json({ access_token: 'long', expires_in: 0 }),
    expected: { ok: false, status: 200 },
  },
  {
    name: 'body is not JSON',
    respond: () => new Response('not json'),
    expected: { ok: false, status: 200 },
  },
  {
    name: 'fetch throws with the request URL',
    respond: (url) => {
      throw new Error('failed ' + url);
    },
    expected: { ok: false },
  },
];

for (const { name, respond, expected: failure } of failures) {
  test(`exchange fails without leaking secrets: ${name}`, async () => {
    const { result } = await withFetch(respond, () => exchangeForLongLivedToken(token, appSecret));
    assert.deepEqual(result, failure);
    assert.ok(!JSON.stringify(result).includes(token));
    assert.ok(!JSON.stringify(result).includes(appSecret));
  });
}
