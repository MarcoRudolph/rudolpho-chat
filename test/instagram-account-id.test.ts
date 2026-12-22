/**
 * Integration test: the Instagram OAuth callback stores the professional account ID.
 *
 * Requires a DISPOSABLE Postgres with the current schema pushed:
 *   INSTAGRAM_ACCOUNT_ID_TEST=1 DISPOSABLE_DB_NAME=<database> POSTGRES_URL=postgres://... npm run test:instagram-account-id
 * (The code under test uses the global `@/drizzle` db, which reads POSTGRES_URL.)
 * Guarded by INSTAGRAM_ACCOUNT_ID_TEST=1 so it never runs against a real database by accident.
 * The suite refuses to run unless POSTGRES_URL opens exactly that database, and never runs against `postgres`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { eq, inArray, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { db } from '../src/drizzle';
import { instagramConnections } from '../src/drizzle/schema/instagram';
import { users } from '../src/drizzle/schema/users';
import { GET } from '../src/app/api/instagram/callback/route';
import { OAUTH_NONCE_COOKIE, generateOAuthNonce, signOAuthState } from '../src/lib/oauth/state';
import { assertDisposableDatabase } from '../src/lib/testing/disposableDb';

const DAY_MS = 24 * 60 * 60 * 1000;

const skip =
  process.env.INSTAGRAM_ACCOUNT_ID_TEST === '1'
    ? false
    : 'set INSTAGRAM_ACCOUNT_ID_TEST=1, DISPOSABLE_DB_NAME=<database> and a POSTGRES_URL that opens exactly that database';

test('instagram account id', { skip }, async (t) => {
  await assertDisposableDatabase();

  // The callback checks the owner in Supabase's auth.users, which `drizzle-kit push` does not create.
  await db.execute(sql`create schema if not exists auth`);
  await db.execute(
    sql`create table if not exists auth.users (id uuid primary key, email text, created_at timestamptz default now())`
  );
  const ownerId = randomUUID();
  await db.execute(sql`insert into auth.users (id, email) values (${ownerId}, ${ownerId + '@test.local'})`);

  const previous = {
    state: process.env.OAUTH_STATE_SECRET,
    appId: process.env.INSTAGRAM_APP_ID,
    appSecret: process.env.INSTAGRAM_APP_SECRET,
  };
  const originalFetch = globalThis.fetch;
  process.env.OAUTH_STATE_SECRET = 'test-state-secret';
  process.env.INSTAGRAM_APP_ID = 'app';
  process.env.INSTAGRAM_APP_SECRET = 'secret';

  const run = String(Date.now());
  const webhookId = '17841' + run;
  const appScopedId = '98739' + run;
  const numericId = Number('7' + run);
  const badId = '17841x' + run;
  const secretToken = 'tok|SECRET|' + run;
  const watched = [webhookId, appScopedId, String(numericId), badId];

  t.after(async () => {
    for (const [key, value] of [
      ['OAUTH_STATE_SECRET', previous.state],
      ['INSTAGRAM_APP_ID', previous.appId],
      ['INSTAGRAM_APP_SECRET', previous.appSecret],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = originalFetch;
    await db.delete(instagramConnections).where(inArray(instagramConnections.igAccountId, watched));
    await db.delete(users).where(eq(users.id, ownerId));
    await db.execute(sql`delete from auth.users where id = ${ownerId}`);
  });

  async function link(stub: {
    tokenUserId: string;
    accessToken: string;
    me: (requestUrl: string) => Response;
    exchange?: (requestUrl: string) => Response;
  }): Promise<{ location: URL; calls: string[]; logs: string[] }> {
    const nonce = generateOAuthNonce();
    const state = await signOAuthState({ flow: 'instagram_login', userId: ownerId, nonce }, 'test-state-secret');
    const calls: string[] = [];
    const logs: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${init?.method ?? 'GET'} ${url.origin}${url.pathname}`);
      if (url.origin + url.pathname === 'https://api.instagram.com/oauth/access_token') {
        return Response.json({
          access_token: stub.accessToken,
          user_id: stub.tokenUserId,
          permissions: 'instagram_business_basic',
        });
      }
      if (url.origin + url.pathname === 'https://graph.instagram.com/access_token') {
        if (stub.exchange) return stub.exchange(url.toString());
        return Response.json({ access_token: 'long_' + stub.accessToken, token_type: 'bearer', expires_in: 5183944 });
      }
      if (url.origin === 'https://graph.instagram.com' && url.pathname === '/v23.0/me') {
        return stub.me(url.toString());
      }
      if (url.pathname.endsWith('/subscribed_apps')) {
        return Response.json({ success: true });
      }
      throw new Error('unexpected fetch ' + url.origin + url.pathname);
    }) as typeof fetch;

    const request = new NextRequest(
      'https://rudolpho-chat.de/api/instagram/callback?code=c&state=' + encodeURIComponent(state),
      { headers: { cookie: `${OAUTH_NONCE_COOKIE}=${nonce}` } }
    );

    const original = { error: console.error, warn: console.warn, log: console.log };
    const collect = (...args: unknown[]) => {
      logs.push(inspect(args, { depth: null }));
    };
    console.error = collect;
    console.warn = collect;
    console.log = collect;
    let response: Response;
    try {
      response = await GET(request);
    } finally {
      console.error = original.error;
      console.warn = original.warn;
      console.log = original.log;
    }
    return { location: new URL(response.headers.get('location')!), calls, logs };
  }

  function assertExpiresInDays(expiresAt: Date | null | undefined, min: number, max: number) {
    assert.ok(expiresAt, 'token_expires_at is set');
    const days = (expiresAt.getTime() - Date.now()) / DAY_MS;
    assert.ok(days > min && days < max, `expires in ${days} days`);
  }

  async function rowsFor(ids: string[]) {
    return db
      .select({ igAccountId: instagramConnections.igAccountId, accessToken: instagramConnections.accessToken })
      .from(instagramConnections)
      .where(inArray(instagramConnections.igAccountId, ids));
  }

  await t.test('stores the professional account ID, not the token user_id', async () => {
    const { location, calls } = await link({
      tokenUserId: appScopedId,
      accessToken: 'tok_1',
      me: () => Response.json({ user_id: webhookId }),
    });
    assert.equal(location.pathname, '/dashboard');
    assert.equal(location.searchParams.get('instagramConnected'), 'true');
    assert.deepEqual(await rowsFor([webhookId, appScopedId]), [{ igAccountId: webhookId, accessToken: 'long_tok_1' }]);
    assert.ok(calls.includes(`POST https://graph.instagram.com/v23.0/${webhookId}/subscribed_apps`));
    const [row] = await db
      .select()
      .from(instagramConnections)
      .where(eq(instagramConnections.igAccountId, webhookId));
    assert.equal(row?.status, 'connected');
    assert.equal(row?.userId, ownerId);
    assertExpiresInDays(row?.tokenExpiresAt, 59, 61);
  });

  await t.test('linking again updates the same row', async () => {
    await link({
      tokenUserId: appScopedId,
      accessToken: 'tok_2',
      me: () => Response.json({ data: [{ user_id: webhookId }] }),
    });
    assert.deepEqual(await rowsFor([webhookId, appScopedId]), [{ igAccountId: webhookId, accessToken: 'long_tok_2' }]);
  });

  // The request URL carries access_token=…; an error text that quotes it must never be logged.
  const leak = (requestUrl: string) => 'request failed: ' + requestUrl;
  const rejected: Array<{ name: string; me: (requestUrl: string) => Response }> = [
    {
      name: 'HTTP 400 whose message echoes the token',
      me: (requestUrl) => Response.json({ error: { message: leak(requestUrl), code: 190 } }, { status: 400 }),
    },
    {
      name: 'fetch throws with the request URL',
      me: (requestUrl) => {
        throw new Error(leak(requestUrl));
      },
    },
    { name: 'only the app-scoped id', me: () => Response.json({ id: appScopedId }) },
    { name: 'data[] with only an id', me: () => Response.json({ data: [{ id: appScopedId }] }) },
    { name: 'empty data[]', me: () => Response.json({ data: [] }) },
    { name: 'user_id is an empty string', me: () => Response.json({ user_id: '' }) },
    { name: 'user_id is not all digits', me: () => Response.json({ user_id: badId }) },
    { name: 'user_id is a JSON number', me: () => Response.json({ user_id: numericId }) },
    { name: 'body is not JSON', me: () => new Response('<html>', { status: 200 }) },
  ];

  await t.test('link fails when the long-lived exchange fails', async () => {
    const before = await db
      .select()
      .from(instagramConnections)
      .where(eq(instagramConnections.igAccountId, webhookId));
    const { location, calls, logs } = await link({
      tokenUserId: appScopedId,
      accessToken: secretToken,
      me: () => Response.json({ user_id: webhookId }),
      exchange: (requestUrl) =>
        Response.json({ error: { message: leak(requestUrl), code: 190 } }, { status: 400 }),
    });
    assert.equal(location.searchParams.get('instagramConnected'), 'false');
    assert.equal(
      location.searchParams.get('instagramError'),
      'Could not get a long-lived Instagram token. Please try again.'
    );
    const after = await db
      .select()
      .from(instagramConnections)
      .where(eq(instagramConnections.igAccountId, webhookId));
    assert.deepEqual(after, before, 'the stored row is unchanged');
    assert.ok(!calls.some((call) => call.endsWith('/subscribed_apps')));
    for (const text of [...logs, location.href]) {
      assert.ok(!text.includes(secretToken), 'raw token in a log or the redirect');
      assert.ok(!text.includes(encodeURIComponent(secretToken)), 'URL-encoded token in a log or the redirect');
    }
  });

  for (const { name, me } of rejected) {
    await t.test(`rejected lookup: ${name}`, async () => {
      const { location, calls, logs } = await link({ tokenUserId: appScopedId, accessToken: secretToken, me });
      assert.equal(location.searchParams.get('instagramConnected'), 'false');
      assert.equal(
        location.searchParams.get('instagramError'),
        'Could not read Instagram account ID. Please try again.'
      );
      // No new row under any ID, and the linked row keeps its token.
      assert.deepEqual(await rowsFor(watched), [{ igAccountId: webhookId, accessToken: 'long_tok_2' }]);
      assert.ok(!calls.some((call) => call.endsWith('/subscribed_apps')));
      for (const text of [...logs, location.href]) {
        assert.ok(!text.includes(secretToken), 'raw token in a log or the redirect');
        assert.ok(!text.includes(encodeURIComponent(secretToken)), 'URL-encoded token in a log or the redirect');
      }
    });
  }
});
