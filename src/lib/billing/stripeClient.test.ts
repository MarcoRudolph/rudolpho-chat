import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

// Stripe's Node client waits for a `secureConnect` event that never fires on Cloudflare Workers,
// so every call hangs. All Stripe traffic has to go through fetch, and never through Next's cache.
test('Stripe requests go through uncached fetch', async () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
  const { stripe } = await import('@/lib/stripe');
  assert.ok(stripe);
  assert.equal((stripe as unknown as { _api: { httpClient: { getClientName(): string } } })._api.httpClient.getClientName(), 'fetch');

  const calls: Array<{ url: string; cache?: RequestCache }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), cache: init?.cache });
    return new Response(JSON.stringify({ id: 'sub_1', object: 'subscription' }), { status: 200 });
  }) as typeof fetch;

  const subscription = await stripe.subscriptions.retrieve('sub_1');

  assert.equal(subscription.id, 'sub_1');
  assert.deepEqual(calls, [{ url: 'https://api.stripe.com/v1/subscriptions/sub_1', cache: 'no-store' }]);
});
