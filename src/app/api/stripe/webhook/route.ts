import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { stripe } from '@/lib/stripe';
import {
  isStripeEventProcessed,
  recordStripeEventFailure,
  runStripeEventOnce,
  type StripeEventRef,
} from '@/lib/billing/stripeWebhookStore';
import { getObjectId, prepareStripeEvent } from '@/lib/billing/stripeWebhookEvents';

export const runtime = 'nodejs';

/**
 * Flow (review finding #4):
 * 1. Verify signature.
 * 2. Fast idempotency check — read errors fail the request (5xx → Stripe retries).
 * 3. Fetch canonical objects from the Stripe API (outside any DB transaction).
 * 4. In ONE Postgres transaction (server-only POSTGRES_URL connection, not the anon
 *    Supabase client): claim event row, write subscription + user entitlement, mark
 *    the event processed. Any failed or zero-row write throws and rolls back.
 * 5. Only then return 200. Failures are recorded as `failed` and retried by Stripe.
 */

export async function POST(req: NextRequest) {
  if (!stripe) {
    return new NextResponse('Stripe not configured', { status: 500 });
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error('STRIPE_WEBHOOK_SECRET is not configured');
    return new NextResponse('Webhook secret not configured', { status: 500 });
  }

  const sig = req.headers.get('stripe-signature');
  if (!sig) {
    return new NextResponse('Missing stripe-signature header', { status: 400 });
  }

  let event: Stripe.Event;
  try {
    const body = await req.text();
    event = stripe.webhooks.constructEvent(body, sig, webhookSecret);
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error occurred';
    console.error('Webhook signature verification failed:', errorMessage);
    return new NextResponse(`Webhook Error: ${errorMessage}`, { status: 400 });
  }

  const ref: StripeEventRef = { id: event.id, type: event.type, objectId: getObjectId(event) };

  try {
    if (await isStripeEventProcessed(event.id)) {
      console.log(`Event ${event.id} already processed, skipping`);
      return NextResponse.json({ received: true, alreadyProcessed: true });
    }

    const apply = await prepareStripeEvent(stripe, event);
    const outcome = await runStripeEventOnce(ref, apply);

    return NextResponse.json(
      outcome === 'duplicate' ? { received: true, alreadyProcessed: true } : { received: true }
    );
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
    console.error('Webhook handler failed:', error);

    try {
      await recordStripeEventFailure(ref, errorMessage);
    } catch (dbError) {
      console.error('Failed to record webhook failure:', dbError);
    }

    // 5xx → Stripe retries; a `failed` row does not short-circuit the retry.
    return new NextResponse('Webhook handler failed', { status: 500 });
  }
}
