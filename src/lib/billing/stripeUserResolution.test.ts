import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveStripeUserId, type StripeUserLookups } from './stripeUserResolution';

const users: Record<string, { stripeCustomerId: string | null }> = {
  u_meta: { stripeCustomerId: null },
  u_cust_meta: { stripeCustomerId: 'cus_1' },
  u_by_customer: { stripeCustomerId: 'cus_2' },
  u_by_sub: { stripeCustomerId: null },
  u_other: { stripeCustomerId: 'cus_other' },
};

const lookups: StripeUserLookups = {
  getUser: async (id) => users[id] ?? null,
  userIdByCustomerId: async (cid) =>
    Object.entries(users).find(([, u]) => u.stripeCustomerId === cid)?.[0] ?? null,
  userIdBySubscriptionId: async (sid) => (sid === 'sub_known' ? 'u_by_sub' : null),
};

test('subscription metadata wins first', async () => {
  const id = await resolveStripeUserId(
    {
      subscriptionId: 'sub_x',
      customerId: 'cus_2',
      subscriptionMetadata: { appUserId: 'u_meta' },
      customerMetadata: { appUserId: 'u_cust_meta' },
    },
    lookups
  );
  assert.equal(id, 'u_meta');
});

test('customer metadata is second', async () => {
  const id = await resolveStripeUserId(
    { subscriptionId: 'sub_x', customerId: 'cus_1', subscriptionMetadata: {}, customerMetadata: { appUserId: 'u_cust_meta' } },
    lookups
  );
  assert.equal(id, 'u_cust_meta');
});

test('falls back to users.stripe_customer_id, then existing subscription row', async () => {
  assert.equal(await resolveStripeUserId({ subscriptionId: 'sub_x', customerId: 'cus_2' }, lookups), 'u_by_customer');
  assert.equal(await resolveStripeUserId({ subscriptionId: 'sub_known', customerId: 'cus_new' }, lookups), 'u_by_sub');
  assert.equal(await resolveStripeUserId({ subscriptionId: 'sub_known', customerId: null }, lookups), 'u_by_sub');
});

test('no match throws (never falls back to email)', async () => {
  await assert.rejects(
    resolveStripeUserId({ subscriptionId: 'sub_x', customerId: 'cus_unknown' }, lookups),
    /No user resolvable/
  );
});

test('metadata pointing at an unknown user throws', async () => {
  await assert.rejects(
    resolveStripeUserId({ subscriptionId: 'sub_x', customerId: 'cus_2', subscriptionMetadata: { appUserId: 'ghost' } }, lookups),
    /unknown user ghost/
  );
});

test('metadata user already bound to a different customer throws', async () => {
  await assert.rejects(
    resolveStripeUserId({ subscriptionId: 'sub_x', customerId: 'cus_2', subscriptionMetadata: { appUserId: 'u_other' } }, lookups),
    /customer mismatch/
  );
});

test('blank metadata is ignored', async () => {
  const id = await resolveStripeUserId(
    { subscriptionId: 'sub_x', customerId: 'cus_2', subscriptionMetadata: { appUserId: '  ' } },
    lookups
  );
  assert.equal(id, 'u_by_customer');
});
