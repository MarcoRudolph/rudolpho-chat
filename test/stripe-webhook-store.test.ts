/**
 * Integration tests for Stripe webhook idempotency (review #4) and the
 * webhook_events lockdown migration (review #6).
 *
 * Requires a DISPOSABLE Postgres: STRIPE_WEBHOOK_TEST_DB_URL=postgres://... npm run test:stripe-webhook
 * The test drops/creates `webhook_events` and the `anon`/`authenticated` roles' grants on it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../src/drizzle/schema';
import {
  isStripeEventProcessed,
  recordStripeEventFailure,
  runStripeEventOnce,
} from '../src/lib/billing/stripeWebhookStore';

const url = process.env.STRIPE_WEBHOOK_TEST_DB_URL;
const skip = url ? false : 'STRIPE_WEBHOOK_TEST_DB_URL not set';

test('stripe webhook store + 0017 migration', { skip }, async (t) => {
  const pool = new Pool({ connectionString: url, max: 5 });
  const db = drizzle(pool, { schema });
  type Db = Parameters<typeof runStripeEventOnce>[2];
  const database = db as unknown as Db;

  await pool.query(`
    DROP TABLE IF EXISTS webhook_events;
    CREATE TABLE webhook_events (
      event_id text PRIMARY KEY, type text NOT NULL, object_id text,
      status text NOT NULL, error text, processed_at timestamptz NOT NULL);
    DROP TABLE IF EXISTS side_effects;
    CREATE TABLE side_effects (event_id text NOT NULL);
  `);

  const ref = (id: string) => ({ id, type: 'customer.subscription.updated', objectId: 'sub_1' });
  const sideEffect = (id: string) => async (tx: Parameters<NonNullable<Parameters<typeof runStripeEventOnce>[1]>>[0]) => {
    await tx.execute(`INSERT INTO side_effects VALUES ('${id}')` as never);
  };
  const count = async (id: string) =>
    Number((await pool.query('SELECT count(*) FROM side_effects WHERE event_id=$1', [id])).rows[0].count);

  await t.test('processes once, then reports duplicate', async () => {
    assert.equal(await runStripeEventOnce(ref('evt_a'), sideEffect('evt_a'), database), 'processed');
    assert.equal(await runStripeEventOnce(ref('evt_a'), sideEffect('evt_a'), database), 'duplicate');
    assert.equal(await count('evt_a'), 1);
    assert.equal(await isStripeEventProcessed('evt_a', database), true);
  });

  await t.test('failed apply rolls back and leaves event retryable', async () => {
    await assert.rejects(
      runStripeEventOnce(ref('evt_b'), async (tx) => {
        await sideEffect('evt_b')(tx);
        throw new Error('entitlement write failed');
      }, database)
    );
    assert.equal(await count('evt_b'), 0, 'side effect rolled back');
    assert.equal(await isStripeEventProcessed('evt_b', database), false);

    await recordStripeEventFailure(ref('evt_b'), 'entitlement write failed', database);
    const failed = await pool.query('SELECT status FROM webhook_events WHERE event_id=$1', ['evt_b']);
    assert.equal(failed.rows[0].status, 'failed');

    // Stripe retry: a `failed` row must not short-circuit processing.
    assert.equal(await runStripeEventOnce(ref('evt_b'), sideEffect('evt_b'), database), 'processed');
    assert.equal(await count('evt_b'), 1);
  });

  await t.test('failure marker never downgrades a processed event', async () => {
    await recordStripeEventFailure(ref('evt_a'), 'late error', database);
    assert.equal(await isStripeEventProcessed('evt_a', database), true);
  });

  await t.test('concurrent deliveries apply exactly once', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => runStripeEventOnce(ref('evt_c'), sideEffect('evt_c'), database))
    );
    assert.equal(results.filter((r) => r === 'processed').length, 1);
    assert.equal(await count('evt_c'), 1);
  });

  await t.test('0017 removes client access to webhook_events', async () => {
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      END $$;
      ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "Authenticated users can view webhook events" ON public.webhook_events FOR SELECT USING (true);
      GRANT SELECT ON webhook_events TO authenticated;
      GRANT ALL ON webhook_events TO anon;
    `);
    const sql = readFileSync(resolve(__dirname, '../drizzle/migrations/0017_restrict_webhook_events.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql); // idempotent

    const priv = await pool.query(`
      SELECT has_table_privilege('authenticated','public.webhook_events','SELECT') AS auth_sel,
             has_table_privilege('anon','public.webhook_events','SELECT') AS anon_sel,
             has_table_privilege('anon','public.webhook_events','INSERT') AS anon_ins,
             (SELECT count(*) FROM pg_policies WHERE tablename='webhook_events') AS policies`);
    assert.deepEqual(priv.rows[0], { auth_sel: false, anon_sel: false, anon_ins: false, policies: '0' });
  });

  await pool.query('DROP TABLE IF EXISTS side_effects; DROP TABLE IF EXISTS webhook_events;');
  await pool.end();
});
