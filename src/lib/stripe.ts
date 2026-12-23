import Stripe from 'stripe';

// Only create Stripe instance if secret key is available
let stripe: Stripe | null = null;

if (process.env.STRIPE_SECRET_KEY) {
  stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
    apiVersion: '2024-06-20',
    // Stripe's default Node client never sends its request on Cloudflare Workers: it waits for a
    // `secureConnect` event that does not fire. `no-store` keeps Next from caching Stripe reads.
    httpClient: Stripe.createFetchHttpClient((input: RequestInfo | URL, init?: RequestInit) =>
      fetch(input, { ...init, cache: 'no-store' })
    ),
  });
}

export { stripe };

// Price mapping. Trimmed because a pasted variable can end in a newline.
const PRICE_MAP = {
  PRO_MONTHLY: process.env.NEXT_PUBLIC_STRIPE_PRICE_PRO?.trim(),
  MAX_MONTHLY: process.env.NEXT_PUBLIC_STRIPE_PRICE_MAX?.trim(),
};

export function mapPriceToPlan(priceId: string | null): 'free' | 'pro' | 'max' {
  if (!priceId) return 'free';
  if (priceId === PRICE_MAP.PRO_MONTHLY) return 'pro';
  if (priceId === PRICE_MAP.MAX_MONTHLY) return 'max';
  return 'free';
}

export function mapPlanToPrice(plan: 'pro' | 'max'): string | null {
  if (plan === 'pro') return PRICE_MAP.PRO_MONTHLY || null;
  if (plan === 'max') return PRICE_MAP.MAX_MONTHLY || null;
  return null;
}
