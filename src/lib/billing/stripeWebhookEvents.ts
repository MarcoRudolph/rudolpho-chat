import { eq } from 'drizzle-orm';
import type Stripe from 'stripe';
import { mapPriceToPlan } from '@/lib/stripe';
import { users } from '@/drizzle/schema/users';
import { subscriptions } from '@/drizzle/schema/subscriptions';
import type { WebhookDbWrite, WebhookTx } from '@/lib/billing/stripeWebhookStore';
import { resolveStripeUserId } from '@/lib/billing/stripeUserResolution';

/**
 * Stripe event → DB write, kept out of the route module so it can be tested against a real
 * database with a fake Stripe client (a Next.js route.ts may only export HTTP handlers).
 */

/** The slice of the Stripe client the webhook handlers use. The real `Stripe` instance fits. */
export type StripeWebhookClient = {
  subscriptions: {
    retrieve(id: string, params?: Stripe.SubscriptionRetrieveParams): Promise<Stripe.Subscription>;
  };
  checkout: {
    sessions: {
      retrieve(id: string, params?: Stripe.Checkout.SessionRetrieveParams): Promise<Stripe.Checkout.Session>;
    };
  };
};

function toDate(unix: number | null | undefined): Date | null {
  return unix ? new Date(unix * 1000) : null;
}

export function getObjectId(event: Stripe.Event): string | null {
  const obj = event.data.object;

  if ('subscription' in obj && obj.subscription) {
    return typeof obj.subscription === 'string' ? obj.subscription : obj.subscription.id;
  }

  if ('id' in obj && obj.id) {
    return obj.id;
  }

  return null;
}

function idOf(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === 'string' ? value : value.id;
}

function subscriptionRow(sub: Stripe.Subscription, userId: string) {
  const item = sub.items.data[0];
  const price = item?.price;
  const priceId = price?.id ?? null;
  const product = price?.product;
  return {
    subscriptionId: sub.id,
    userId,
    customerId: idOf(sub.customer) ?? '',
    status: sub.status,
    cancelAtPeriodEnd: sub.cancel_at_period_end ?? false,
    currentPeriodStart: toDate(sub.current_period_start),
    currentPeriodEnd: toDate(sub.current_period_end),
    trialEnd: toDate(sub.trial_end),
    priceId,
    productId: product && typeof product === 'object' ? product.id : typeof product === 'string' ? product : null,
    plan: mapPriceToPlan(priceId),
    quantity: item?.quantity ?? 1,
    latestInvoiceId: idOf(sub.latest_invoice),
    updatedAt: new Date(),
  };
}

/** Upsert by Stripe subscription ID so out-of-order/duplicate events converge. */
async function upsertSubscription(tx: WebhookTx, row: ReturnType<typeof subscriptionRow>) {
  const updatable: Partial<typeof row> = { ...row };
  delete updatable.subscriptionId;
  await tx
    .insert(subscriptions)
    .values(row)
    .onConflictDoUpdate({ target: subscriptions.subscriptionId, set: updatable });
}

async function syncUserEntitlement(tx: WebhookTx, row: ReturnType<typeof subscriptionRow>) {
  const isActiveStatus = row.status === 'active' || row.status === 'trialing';
  const isPaidPlan = (row.plan === 'pro' || row.plan === 'max') && isActiveStatus;

  const updated = await tx
    .update(users)
    .set({
      stripeCustomerId: row.customerId || null,
      subscriptionStatus: row.status || (isPaidPlan ? 'active' : 'free'),
      subscriptionPlan: row.plan,
      subscriptionStartDate: row.currentPeriodStart,
      subscriptionEndDate: row.currentPeriodEnd,
      isPro: isPaidPlan,
      updatedAt: new Date(),
    })
    .where(eq(users.id, row.userId))
    .returning({ id: users.id });

  if (updated.length === 0) {
    throw new Error(`Entitlement update matched no user (${row.userId})`);
  }
}

async function prepareCheckoutSessionCompleted(
  client: StripeWebhookClient,
  event: Stripe.Event
): Promise<WebhookDbWrite | null> {
  const session = event.data.object as Stripe.Checkout.Session;
  const customerId = idOf(session.customer);
  const appUserId = session.metadata?.appUserId;
  if (!appUserId || !customerId) return null;

  const s = await client.checkout.sessions.retrieve(session.id, {
    expand: ['subscription'],
  });

  // appUserId (set server-side at checkout creation) is the source of truth; the customer's
  // email is not required and never used to pick the user (Hermes defect #4).
  const sub = typeof s.subscription === 'string'
    ? await client.subscriptions.retrieve(s.subscription)
    : s.subscription;

  return async (tx) => {
    const linked = await tx
      .update(users)
      .set({ stripeCustomerId: customerId, updatedAt: new Date() })
      .where(eq(users.id, appUserId))
      .returning({ id: users.id });

    if (linked.length === 0) {
      throw new Error(`Checkout user not found (${appUserId})`);
    }

    if (sub) {
      const row = subscriptionRow(sub, appUserId);
      await upsertSubscription(tx, row);
      await syncUserEntitlement(tx, row);
    }
  };
}

async function prepareSubscriptionChange(
  client: StripeWebhookClient,
  event: Stripe.Event
): Promise<WebhookDbWrite> {
  const payload = event.data.object as Stripe.Subscription;

  // Re-fetch canonical subscription to avoid stale/out-of-order data.
  const sub = await client.subscriptions.retrieve(payload.id, {
    expand: ['customer', 'items.data.price.product', 'latest_invoice.payment_intent'],
  });

  const customer = sub.customer;
  const customerMetadata =
    customer && typeof customer === 'object' && !customer.deleted ? customer.metadata : null;

  return async (tx) => {
    // Hermes defect #4: never resolve by email (changed/shared emails bind the wrong user).
    const userId = await resolveStripeUserId(
      {
        subscriptionId: sub.id,
        customerId: idOf(sub.customer),
        subscriptionMetadata: sub.metadata,
        customerMetadata,
      },
      {
        getUser: async (id) => {
          const [user] = await tx
            .select({ stripeCustomerId: users.stripeCustomerId })
            .from(users)
            .where(eq(users.id, id))
            .limit(1);
          return user ?? null;
        },
        userIdByCustomerId: async (customerId) => {
          const [user] = await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.stripeCustomerId, customerId))
            .limit(1);
          return user?.id ?? null;
        },
        userIdBySubscriptionId: async (subscriptionId) => {
          const [row] = await tx
            .select({ userId: subscriptions.userId })
            .from(subscriptions)
            .where(eq(subscriptions.subscriptionId, subscriptionId))
            .limit(1);
          return row?.userId ?? null;
        },
      }
    );

    const row = subscriptionRow(sub, userId);
    await upsertSubscription(tx, row);
    await syncUserEntitlement(tx, row);
  };
}

function prepareInvoice(event: Stripe.Event): WebhookDbWrite | null {
  const invoice = event.data.object as Stripe.Invoice;
  const subId = idOf(invoice.subscription);
  if (!subId) return null;

  return async (tx) => {
    // Zero rows is acceptable: the invoice may precede the subscription row, and the
    // subscription upsert also carries latest_invoice_id.
    await tx
      .update(subscriptions)
      .set({ latestInvoiceId: invoice.id, updatedAt: new Date() })
      .where(eq(subscriptions.subscriptionId, subId));
  };
}

export async function prepareStripeEvent(client: StripeWebhookClient, event: Stripe.Event): Promise<WebhookDbWrite | null> {
  switch (event.type) {
    case 'checkout.session.completed':
      return prepareCheckoutSessionCompleted(client, event);

    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      return prepareSubscriptionChange(client, event);

    case 'invoice.paid':
    case 'invoice.payment_failed':
      return prepareInvoice(event);

    default:
      console.log(`Unhandled event type: ${event.type}`);
      return null;
  }
}
