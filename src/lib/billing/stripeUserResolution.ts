/**
 * Resolves which app user a Stripe subscription belongs to (Hermes defect #4).
 *
 * Never by email: an email can change on either side or be shared, which would bind a paid
 * subscription to the wrong account. Order (first match wins):
 *   1. subscription.metadata.appUserId   (set by createCheckoutSession → subscription_data.metadata)
 *   2. customer.metadata.appUserId       (set when the Stripe customer is created)
 *   3. users.stripe_customer_id = customerId
 *   4. existing subscriptions row for this subscription id
 * No match → throw (the webhook returns 5xx and Stripe retries; nothing is written).
 */

export type StripeUserLookups = {
  /** null when no such user exists. */
  getUser: (userId: string) => Promise<{ stripeCustomerId: string | null } | null>;
  userIdByCustomerId: (customerId: string) => Promise<string | null>;
  userIdBySubscriptionId: (subscriptionId: string) => Promise<string | null>;
};

export type StripeSubscriptionRef = {
  subscriptionId: string;
  customerId: string | null;
  subscriptionMetadata?: Record<string, string> | null;
  customerMetadata?: Record<string, string> | null;
};

function metadataUserId(metadata: Record<string, string> | null | undefined): string | null {
  const value = metadata?.appUserId;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export async function resolveStripeUserId(ref: StripeSubscriptionRef, lookups: StripeUserLookups): Promise<string> {
  const candidates: Array<[string, string | null]> = [
    ['subscription.metadata.appUserId', metadataUserId(ref.subscriptionMetadata)],
    ['customer.metadata.appUserId', metadataUserId(ref.customerMetadata)],
  ];
  for (const [source, userId] of candidates) {
    if (!userId) continue;
    const user = await lookups.getUser(userId);
    if (!user) throw new Error(`Stripe ${source} references unknown user ${userId} (subscription ${ref.subscriptionId})`);
    if (user.stripeCustomerId && ref.customerId && user.stripeCustomerId !== ref.customerId) {
      throw new Error(
        `Stripe customer mismatch for user ${userId}: stored ${user.stripeCustomerId}, event ${ref.customerId} (subscription ${ref.subscriptionId})`
      );
    }
    return userId;
  }

  if (ref.customerId) {
    const byCustomer = await lookups.userIdByCustomerId(ref.customerId);
    if (byCustomer) return byCustomer;
  }

  const bySubscription = await lookups.userIdBySubscriptionId(ref.subscriptionId);
  if (bySubscription) return bySubscription;

  throw new Error(
    `No user resolvable for Stripe subscription ${ref.subscriptionId} (customer ${ref.customerId ?? 'none'})`
  );
}
