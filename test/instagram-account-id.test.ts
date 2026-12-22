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
import {
  instagramConnections,
  instagramDmPending,
  instagramMessages,
  instagramPromoAudit,
  instagramThreads,
} from '../src/drizzle/schema/instagram';
import { users } from '../src/drizzle/schema/users';
import { GET } from '../src/app/api/instagram/callback/route';
import { POST as processPending } from '../src/app/api/instagram/process-pending/route';
import { POST as receiveWebhook } from '../src/app/api/instagram/webhook/route';
import { refreshExpiringInstagramTokens } from '../src/lib/instagram/accessToken';
import { isInstagramConnectionUsable } from '../src/lib/instagram/connectionStatus';
import { processIncomingDm, type StoredMessageInput } from '../src/lib/instagram/dmPipeline';
import { enqueueInstagramDm } from '../src/lib/instagram/dmQueue';
import { computeInstagramWebhookSignature } from '../src/lib/instagram/webhookSignature';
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
    login?: () => Response;
  }): Promise<{ location: URL; calls: string[]; logs: string[] }> {
    const nonce = generateOAuthNonce();
    const state = await signOAuthState({ flow: 'instagram_login', userId: ownerId, nonce }, 'test-state-secret');
    const calls: string[] = [];
    const logs: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${init?.method ?? 'GET'} ${url.origin}${url.pathname}`);
      if (url.origin + url.pathname === 'https://api.instagram.com/oauth/access_token') {
        if (stub.login) return stub.login();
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

  const unusableLogins: Array<{ name: string; login: () => Response; expected: RegExp[] }> = [
    {
      name: 'JSON without a token',
      login: () => Response.json({ error_type: 'OAuthException', code: 400, error_message: 'bad ' + secretToken }),
      expected: [/'error_type', 'code', 'error_message'/, /errorType: 'OAuthException'/, /errorCode: 400/],
    },
    {
      name: 'not JSON',
      login: () => new Response('<html>' + secretToken, { headers: { 'content-type': 'text/html' } }),
      expected: [/contentType: 'text\/html'/, /responseKeys: null/],
    },
  ];
  for (const { name, login, expected } of unusableLogins) {
    await t.test(`a login response without a token is described by its shape only: ${name}`, async () => {
      const { location, logs } = await link({
        tokenUserId: appScopedId,
        accessToken: secretToken,
        me: () => Response.json({ user_id: webhookId }),
        login,
      });
      assert.equal(location.searchParams.get('instagramConnected'), 'false');
      const line = logs.find((text) => text.includes('Instagram token exchange failed'));
      assert.ok(line);
      for (const pattern of expected) assert.match(line, pattern);
      for (const text of [...logs, location.href]) assert.ok(!text.includes(secretToken));
    });
  }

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

  type ConnectionRow = typeof instagramConnections.$inferSelect;
  const inDays = (days: number) => new Date(Date.now() + days * DAY_MS);
  let rowCount = 0;

  /** Inserts connection rows with IDs of their own, runs `body`, and deletes the rows again. */
  async function withConnections(
    rows: Array<Partial<ConnectionRow>>,
    body: (ids: string[]) => Promise<void>
  ): Promise<void> {
    const values = rows.map((row) => ({
      igAccountId: `555${run}${(rowCount += 1)}`,
      userId: ownerId,
      status: 'connected',
      accessToken: 'old',
      ...row,
    }));
    const ids = values.map((row) => row.igAccountId);
    await db.insert(instagramConnections).values(values);
    try {
      await body(ids);
    } finally {
      await db.delete(instagramConnections).where(inArray(instagramConnections.igAccountId, ids));
    }
  }

  async function connection(igAccountId: string): Promise<ConnectionRow> {
    const [row] = await db
      .select()
      .from(instagramConnections)
      .where(eq(instagramConnections.igAccountId, igAccountId));
    assert.ok(row);
    return row;
  }

  /** Answers refresh calls with `respond(token)`; any other request fails the test. Returns the tokens it saw. */
  function stubRefresh(respond: (token: string) => Response | Promise<Response>): string[] {
    const tokens: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      assert.equal(url.origin + url.pathname, 'https://graph.instagram.com/refresh_access_token');
      const token = url.searchParams.get('access_token') ?? '';
      tokens.push(token);
      return respond(token);
    }) as typeof fetch;
    return tokens;
  }

  /** Collects everything logged while `body` runs. */
  async function captureLogs(body: () => Promise<void>): Promise<string[]> {
    const logs: string[] = [];
    const original = { error: console.error, warn: console.warn, log: console.log };
    const collect = (...args: unknown[]) => {
      logs.push(inspect(args, { depth: null }));
    };
    console.error = collect;
    console.warn = collect;
    console.log = collect;
    try {
      await body();
    } finally {
      console.error = original.error;
      console.warn = original.warn;
      console.log = original.log;
    }
    return logs;
  }

  const renewed = () => Response.json({ access_token: 'new', token_type: 'bearer', expires_in: 5183944 });
  const invalidToken = (token: string) =>
    Response.json({ error: { message: 'invalid token ' + token, code: 190 } }, { status: 400 });

  await t.test('refreshes a token that expires within 10 days', async () => {
    await withConnections([{ tokenExpiresAt: inDays(5) }], async ([id]) => {
      const tokens = stubRefresh(renewed);
      await captureLogs(refreshExpiringInstagramTokens);
      assert.deepEqual(tokens, ['old']);
      const row = await connection(id!);
      assert.equal(row.accessToken, 'new');
      assert.equal(row.status, 'connected');
      assertExpiresInDays(row.tokenExpiresAt, 59, 61);
    });
  });

  await t.test('leaves other rows alone', async () => {
    await withConnections(
      [
        { tokenExpiresAt: inDays(30) },
        { tokenExpiresAt: inDays(-1) },
        { tokenExpiresAt: null },
        { tokenExpiresAt: inDays(5), status: 'disconnected' },
        { tokenExpiresAt: inDays(5), accessToken: null },
      ],
      async (ids) => {
        const before = await Promise.all(ids.map(connection));
        const tokens = stubRefresh(renewed);
        await captureLogs(refreshExpiringInstagramTokens);
        assert.deepEqual(tokens, []);
        assert.deepEqual(await Promise.all(ids.map(connection)), before);
      }
    );
  });

  await t.test('a run refreshes at most 3 tokens', async () => {
    await withConnections(
      Array.from({ length: 5 }, () => ({ tokenExpiresAt: inDays(5) })),
      async () => {
        const tokens = stubRefresh(renewed);
        await captureLogs(refreshExpiringInstagramTokens);
        assert.equal(tokens.length, 3);
      }
    );
  });

  await t.test('a failed refresh changes nothing and does not stop the others', async () => {
    const transient: Array<[string, () => Response]> = [
      ['HTTP 500', () => new Response('oops', { status: 500 })],
      ['HTTP 429', () => Response.json({ error: { message: 'slow down', code: 4 } }, { status: 429 })],
      ['another API error', () => Response.json({ error: { message: 'no', code: 10 } }, { status: 400 })],
      ['no answer', () => { throw new Error('network'); }],
    ];
    for (const [name, respond] of transient) {
      await withConnections(
        [
          { tokenExpiresAt: inDays(5), accessToken: 'fails' },
          { tokenExpiresAt: inDays(5), accessToken: 'works' },
        ],
        async ([failing, working]) => {
          const before = await connection(failing!);
          stubRefresh((token) => (token === 'fails' ? respond() : renewed()));
          await captureLogs(refreshExpiringInstagramTokens);
          assert.deepEqual(await connection(failing!), before, name);
          assert.equal((await connection(working!)).accessToken, 'new', name);
        }
      );
    }
  });

  await t.test('a token Meta rejects with code 190 disconnects the account', async () => {
    await withConnections([{ tokenExpiresAt: inDays(5), accessToken: secretToken }], async ([id]) => {
      stubRefresh(invalidToken);
      const logs = await captureLogs(refreshExpiringInstagramTokens);
      const row = await connection(id!);
      assert.equal(row.status, 'disconnected');
      assert.equal(row.accessToken, null);
      assert.ok(logs.some((text) => text.includes(id!) && text.includes('190')));
      for (const text of logs) {
        assert.ok(!text.includes(secretToken));
        assert.ok(!text.includes(encodeURIComponent(secretToken)));
      }
    });
  });

  for (const [name, respond] of [
    ['successful', renewed],
    ['rejected', invalidToken],
  ] as const) {
    await t.test(`a relink during a ${name} refresh wins`, async () => {
      await withConnections([{ tokenExpiresAt: inDays(5) }], async ([id]) => {
        stubRefresh(async (token) => {
          await db
            .update(instagramConnections)
            .set({ accessToken: 'relinked' })
            .where(eq(instagramConnections.igAccountId, id!));
          return respond(token);
        });
        await captureLogs(refreshExpiringInstagramTokens);
        const row = await connection(id!);
        assert.equal(row.accessToken, 'relinked');
        assert.equal(row.status, 'connected');
      });
    });
  }

  const dm = (igAccountId: string, platformMessageId: string): StoredMessageInput => ({
    igAccountId,
    threadKey: `dm:${platformMessageId}`,
    platformMessageId,
    messageKind: 'dm',
    direction: 'incoming',
    senderIgId: 'sender',
    recipientIgId: igAccountId,
    messageText: 'hi',
    sentAt: new Date().toISOString(),
    rawPayload: {},
    participantIgId: 'sender',
  });
  const threadState = { incomingMessageCount: 1, outgoingMessageCount: 0, lastPromoAt: null };

  /** Runs the cron route as if it were `minute` past the next full hour. */
  async function runCronAtMinute(minute: number, body: () => Promise<void>): Promise<void> {
    const previousSecret = process.env.INSTAGRAM_CRON_SECRET;
    process.env.INSTAGRAM_CRON_SECRET = 'test-cron-secret';
    const hourMs = 60 * 60 * 1000;
    const now = (Math.floor(Date.now() / hourMs) + 1) * hourMs + minute * 60_000 + 30_000;
    t.mock.timers.enable({ apis: ['Date'], now });
    try {
      await body();
    } finally {
      t.mock.timers.reset();
      if (previousSecret === undefined) delete process.env.INSTAGRAM_CRON_SECRET;
      else process.env.INSTAGRAM_CRON_SECRET = previousSecret;
    }
  }

  async function callCron(): Promise<void> {
    let status = 0;
    await captureLogs(async () => {
      const response = await processPending(
        new NextRequest('https://rudolpho-chat.de/api/instagram/process-pending', {
          method: 'POST',
          headers: { 'x-cron-secret': 'test-cron-secret' },
        })
      );
      status = response.status;
    });
    assert.equal(status, 200);
  }

  for (const minute of [0, 1, 4]) {
    await t.test(`cron route in minute ${minute} renews a due token past its original expiry`, async () => {
      await runCronAtMinute(minute, async () => {
        const originalExpiry = inDays(5);
        await withConnections([{ tokenExpiresAt: originalExpiry }], async ([id]) => {
          stubRefresh(renewed);
          await callCron();
          const row = await connection(id!);
          assert.equal(row.accessToken, 'new');
          assert.equal(isInstagramConnectionUsable(row, new Date(originalExpiry.getTime() + DAY_MS)), true);
        });
      });
    });
  }

  await t.test('cron route in minute 5 does not refresh', async () => {
    await runCronAtMinute(5, async () => {
      await withConnections([{ tokenExpiresAt: inDays(5) }], async () => {
        const tokens = stubRefresh(renewed);
        await callCron();
        assert.deepEqual(tokens, []);
      });
    });
  });

  await t.test('cron route disconnects on code 190 and keeps the row on a transient failure', async () => {
    await runCronAtMinute(1, async () => {
      await withConnections(
        [
          { tokenExpiresAt: inDays(5), accessToken: 'revoked' },
          { tokenExpiresAt: inDays(5), accessToken: 'unlucky' },
        ],
        async ([revoked, unlucky]) => {
          const before = await connection(unlucky!);
          stubRefresh((token) =>
            token === 'revoked' ? invalidToken(token) : new Response('oops', { status: 500 })
          );
          await callCron();
          const row = await connection(revoked!);
          assert.equal(row.status, 'disconnected');
          assert.equal(row.accessToken, null);
          assert.deepEqual(await connection(unlucky!), before);
        }
      );
    });
  });

  await t.test('cron route refreshes before it processes the DM batch', async () => {
    const mid = `order_${run}`;
    const jobStatus = async () => {
      const [job] = await db
        .select({ status: instagramDmPending.status })
        .from(instagramDmPending)
        .where(eq(instagramDmPending.platformMessageId, mid));
      return job?.status;
    };
    try {
      await enqueueInstagramDm(dm(`unlinked${run}`, mid), threadState, new Date(Date.now() - DAY_MS));
      await runCronAtMinute(0, async () => {
        await withConnections([{ tokenExpiresAt: inDays(5) }], async () => {
          let statusDuringRefresh: string | undefined;
          stubRefresh(async () => {
            statusDuringRefresh = await jobStatus();
            return renewed();
          });
          await callCron();
          assert.equal(statusDuringRefresh, 'pending');
          assert.equal(await jobStatus(), 'done');
        });
      });
    } finally {
      await db.delete(instagramDmPending).where(eq(instagramDmPending.platformMessageId, mid));
      await db.delete(instagramPromoAudit).where(eq(instagramPromoAudit.platformMessageId, mid));
    }
  });

  await t.test('no reply without a usable connection', async () => {
    const previousToken = process.env.INSTAGRAM_ACCESS_TOKEN;
    process.env.INSTAGRAM_ACCESS_TOKEN = 'env-token';
    try {
      await withConnections(
        [
          { tokenExpiresAt: inDays(-1) },
          { tokenExpiresAt: null, accessToken: null },
          { tokenExpiresAt: inDays(5), status: 'disconnected' },
        ],
        async (ids) => {
          const calls = stubRefresh(renewed);
          for (const id of ids) {
            const mid = `unusable_${id}`;
            await captureLogs(() => processIncomingDm({ inboundMessage: dm(id, mid), threadState }));
            const audits = await db
              .select({ reason: instagramPromoAudit.reason })
              .from(instagramPromoAudit)
              .where(eq(instagramPromoAudit.platformMessageId, mid));
            await db.delete(instagramPromoAudit).where(eq(instagramPromoAudit.platformMessageId, mid));
            assert.deepEqual(audits, [{ reason: 'missing_connection_or_token' }]);
          }
          assert.deepEqual(calls, []);
        }
      );
    } finally {
      if (previousToken === undefined) delete process.env.INSTAGRAM_ACCESS_TOKEN;
      else process.env.INSTAGRAM_ACCESS_TOKEN = previousToken;
    }
  });

  /** Delivers one signed webhook request with one text DM per account ID. */
  async function deliver(accountIds: string[]) {
    const body = JSON.stringify({
      object: 'instagram',
      entry: accountIds.map((id) => ({
        id,
        messaging: [
          {
            sender: { id: 'follower' },
            recipient: { id },
            timestamp: Date.now(),
            message: { mid: `hook_${id}`, text: 'hi' },
          },
        ],
      })),
    });
    const signature = await computeInstagramWebhookSignature(body, 'secret');
    let response: Response | undefined;
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    await captureLogs(async () => {
      console.warn = (...args: unknown[]) => {
        warnings.push(args);
      };
      response = await receiveWebhook(
        new NextRequest('https://rudolpho-chat.de/api/instagram/webhook', {
          method: 'POST',
          body,
          headers: { 'x-hub-signature-256': signature },
        })
      );
    });
    console.warn = originalWarn;
    assert.ok(response);
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, warnings };
  }

  async function storedRows(id: string) {
    const [threads, messages, jobs] = await Promise.all([
      db.select().from(instagramThreads).where(eq(instagramThreads.igAccountId, id)),
      db.select().from(instagramMessages).where(eq(instagramMessages.igAccountId, id)),
      db.select().from(instagramDmPending).where(eq(instagramDmPending.igAccountId, id)),
    ]);
    return { threads: threads.length, messages: messages.length, jobs: jobs.length };
  }

  async function deleteStoredRows(id: string) {
    await db.delete(instagramDmPending).where(eq(instagramDmPending.igAccountId, id));
    await db.delete(instagramMessages).where(eq(instagramMessages.igAccountId, id));
    await db.delete(instagramThreads).where(eq(instagramThreads.igAccountId, id));
  }

  await t.test('webhook: an unlinked account is acknowledged and nothing is stored', async () => {
    const unlinked = `666${run}`;
    try {
      const { status, body, warnings } = await deliver([unlinked]);
      assert.equal(status, 200);
      assert.equal(body.received, true);
      assert.equal(body.stored, 0);
      assert.equal(body.storeErrors, 0);
      assert.deepEqual(await storedRows(unlinked), { threads: 0, messages: 0, jobs: 0 });
      assert.equal(warnings.length, 1);
      assert.ok(inspect(warnings[0]).includes(unlinked));
    } finally {
      await deleteStoredRows(unlinked);
    }
  });

  await t.test('webhook: a mixed batch stores and queues only the linked account', async () => {
    const unlinked = `667${run}`;
    await withConnections([{ tokenExpiresAt: inDays(50) }], async ([linked]) => {
      try {
        const { status, body, warnings } = await deliver([unlinked, linked!]);
        assert.equal(status, 200);
        assert.equal(body.stored, 1);
        assert.equal(body.enqueued, 1);
        assert.deepEqual(await storedRows(linked!), { threads: 1, messages: 1, jobs: 1 });
        assert.deepEqual(await storedRows(unlinked), { threads: 0, messages: 0, jobs: 0 });
        assert.equal(warnings.length, 1);
      } finally {
        await deleteStoredRows(linked!);
        await deleteStoredRows(unlinked);
      }
    });
  });

  await t.test('webhook: a disconnected account still counts as linked', async () => {
    await withConnections([{ status: 'disconnected', accessToken: null }], async ([id]) => {
      try {
        const { status, body, warnings } = await deliver([id!]);
        assert.equal(status, 200);
        assert.equal(body.stored, 1);
        assert.equal(warnings.length, 0);
      } finally {
        await deleteStoredRows(id!);
      }
    });
  });
});
