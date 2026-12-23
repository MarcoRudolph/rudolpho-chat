import assert from 'node:assert/strict';
import { test } from 'node:test';

// The build variables carried a trailing newline, and Next inlines NEXT_PUBLIC_* at build time:
// Stripe rejected the price at checkout, and the webhook would have stored a paying customer as free.
test('price ids work when the variable has a trailing newline', async () => {
  process.env.NEXT_PUBLIC_STRIPE_PRICE_PRO = 'price_pro\n';
  process.env.NEXT_PUBLIC_STRIPE_PRICE_MAX = ' \n';
  const { mapPlanToPrice, mapPriceToPlan } = await import('@/lib/stripe');

  assert.equal(mapPlanToPrice('pro'), 'price_pro');
  assert.equal(mapPriceToPlan('price_pro'), 'pro');
  assert.equal(mapPlanToPrice('max'), null);
});
