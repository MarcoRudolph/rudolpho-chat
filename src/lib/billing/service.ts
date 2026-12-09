import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from '@/drizzle';
import { instagramConnections, instagramMessages } from '@/drizzle/schema/instagram';
import { subscriptions } from '@/drizzle/schema/subscriptions';
import { billingLedger, userBillingCycles } from '@/drizzle/schema/billing';
import {
  BILLING_PLAN_CONFIG,
  BillingPlan,
  creditsFromCostMicros,
  microsFromCredits,
  normalizePlan,
} from './plans';

type BillingPeriod = {
  plan: BillingPlan;
  periodStart: Date;
  periodEnd: Date;
};

export type BillingUsageSummary = {
  plan: BillingPlan;
  periodStart: string;
  periodEnd: string;
  creditsTotal: number;
  creditsUsed: number;
  creditsRemaining: number;
  apiBudgetMicros: number;
  apiCostMicros: number;
};

function getCurrentMonthPeriod(now: Date): { start: Date; end: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return { start, end };
}

/**
 * Entitling subscriptions are filtered in SQL (review #14): a newer canceled/past_due row
 * must not hide an older subscription that is still active or trialing.
 */
function entitledSubscriptionWhere(userId: string, now: Date) {
  return and(
    eq(subscriptions.userId, userId),
    inArray(subscriptions.status, ['active', 'trialing']),
    gt(subscriptions.currentPeriodEnd, now)
  );
}

async function resolveActivePlanAndPeriod(userId: string, now = new Date()): Promise<BillingPeriod> {
  const rows = await db
    .select({
      plan: subscriptions.plan,
      status: subscriptions.status,
      currentPeriodStart: subscriptions.currentPeriodStart,
      currentPeriodEnd: subscriptions.currentPeriodEnd,
    })
    .from(subscriptions)
    .where(entitledSubscriptionWhere(userId, now))
    .orderBy(desc(subscriptions.currentPeriodEnd), desc(subscriptions.createdAt))
    .limit(1);

  const row = rows[0];
  if (row && row.currentPeriodStart && row.currentPeriodEnd) {
    return {
      plan: normalizePlan(row.plan),
      periodStart: new Date(row.currentPeriodStart),
      periodEnd: new Date(row.currentPeriodEnd),
    };
  }

  const { start, end } = getCurrentMonthPeriod(now);
  return {
    plan: 'free',
    periodStart: start,
    periodEnd: end,
  };
}

export async function ensureBillingCycle(userId: string, now = new Date()) {
  const period = await resolveActivePlanAndPeriod(userId, now);
  const planConfig = BILLING_PLAN_CONFIG[period.plan];

  const existing = await db
    .select()
    .from(userBillingCycles)
    .where(
      and(
        eq(userBillingCycles.userId, userId),
        eq(userBillingCycles.periodStart, period.periodStart),
        eq(userBillingCycles.periodEnd, period.periodEnd)
      )
    )
    .limit(1);

  if (existing[0]) {
    return existing[0];
  }

  // Concurrent first use: only one transaction inserts the cycle (unique on
  // user/period) and its grant; the others re-read the winner's row.
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(userBillingCycles)
      .values({
        userId,
        plan: period.plan,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        creditsTotal: planConfig.monthlyCredits,
        creditsUsed: 0,
        apiBudgetMicros: microsFromCredits(planConfig.monthlyCredits),
        apiCostMicros: 0,
      })
      .onConflictDoNothing({
        target: [userBillingCycles.userId, userBillingCycles.periodStart, userBillingCycles.periodEnd],
      })
      .returning();

    const created = inserted[0];
    if (created) {
      await tx.insert(billingLedger).values({
        userId,
        billingCycleId: created.id,
        eventType: 'grant',
        creditsDelta: planConfig.monthlyCredits,
        apiCostMicros: 0,
        metadata: {
          reason: 'cycle_grant',
          plan: period.plan,
        },
      });
      return created;
    }

    const [winner] = await tx
      .select()
      .from(userBillingCycles)
      .where(
        and(
          eq(userBillingCycles.userId, userId),
          eq(userBillingCycles.periodStart, period.periodStart),
          eq(userBillingCycles.periodEnd, period.periodEnd)
        )
      )
      .limit(1);
    if (!winner) {
      throw new Error('Failed to create billing cycle');
    }
    return winner;
  });
}

export async function getBillingUsageSummary(userId: string): Promise<BillingUsageSummary> {
  const cycle = await ensureBillingCycle(userId);
  const creditsRemaining = Math.max(0, cycle.creditsTotal - cycle.creditsUsed);
  return {
    plan: normalizePlan(cycle.plan),
    periodStart: cycle.periodStart.toISOString(),
    periodEnd: cycle.periodEnd.toISOString(),
    creditsTotal: cycle.creditsTotal,
    creditsUsed: cycle.creditsUsed,
    creditsRemaining,
    apiBudgetMicros: cycle.apiBudgetMicros,
    apiCostMicros: cycle.apiCostMicros,
  };
}

export async function canAffordEstimatedMessage(userId: string): Promise<{
  allowed: boolean;
  requiredCredits: number;
  remainingCredits: number;
  plan: BillingPlan;
}> {
  const cycle = await ensureBillingCycle(userId);
  const plan = normalizePlan(cycle.plan);
  const remaining = Math.max(0, cycle.creditsTotal - cycle.creditsUsed);
  const required = BILLING_PLAN_CONFIG[plan].estimatedMinCreditsToSend;
  return {
    allowed: remaining >= required,
    requiredCredits: required,
    remainingCredits: remaining,
    plan,
  };
}

class InsufficientCreditsRollback extends Error {
  constructor(readonly creditsDebited: number, readonly remainingCredits: number) {
    super('insufficient credits');
  }
}

/**
 * Debits usage credits exactly once per `platformMessageId` (review #10).
 *
 * One transaction: (1) insert the ledger row — the unique (event_type, platform_message_id)
 * index makes a concurrent duplicate wait and then no-op; (2) conditionally increment the
 * cycle only if enough credits remain. If (2) matches no row, the whole transaction rolls
 * back, so there is no ledger row without a cycle increment and no overspend.
 */
export async function recordUsageDebit(input: {
  userId: string;
  igAccountId?: string | null;
  threadKey?: string | null;
  platformMessageId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  apiCostMicros: number;
  metadata?: Record<string, unknown>;
}): Promise<{ ok: boolean; creditsDebited: number; remainingCredits: number }> {
  const cycle = await ensureBillingCycle(input.userId);
  const creditsDebited = creditsFromCostMicros(input.apiCostMicros);

  try {
    return await db.transaction(async (tx) => {
      const ledger = await tx
        .insert(billingLedger)
        .values({
          userId: input.userId,
          billingCycleId: cycle.id,
          eventType: 'usage',
          creditsDelta: -creditsDebited,
          apiCostMicros: input.apiCostMicros,
          model: input.model,
          promptTokens: input.promptTokens,
          completionTokens: input.completionTokens,
          totalTokens: input.totalTokens,
          platformMessageId: input.platformMessageId,
          igAccountId: input.igAccountId ?? null,
          threadKey: input.threadKey ?? null,
          metadata: input.metadata ?? null,
        })
        .onConflictDoNothing({ target: [billingLedger.eventType, billingLedger.platformMessageId] })
        .returning({ id: billingLedger.id });

      if (ledger.length === 0) {
        // Already debited for this message: report the original debit, change nothing.
        const [existing] = await tx
          .select({ creditsDelta: billingLedger.creditsDelta, billingCycleId: billingLedger.billingCycleId })
          .from(billingLedger)
          .where(and(eq(billingLedger.eventType, 'usage'), eq(billingLedger.platformMessageId, input.platformMessageId)))
          .limit(1);
        const [current] = await tx
          .select({ creditsTotal: userBillingCycles.creditsTotal, creditsUsed: userBillingCycles.creditsUsed })
          .from(userBillingCycles)
          .where(eq(userBillingCycles.id, existing?.billingCycleId ?? cycle.id))
          .limit(1);
        return {
          ok: true,
          creditsDebited: Math.abs(existing?.creditsDelta ?? 0),
          remainingCredits: current ? Math.max(0, current.creditsTotal - current.creditsUsed) : 0,
        };
      }

      const updated = await tx
        .update(userBillingCycles)
        .set({
          creditsUsed: sql`${userBillingCycles.creditsUsed} + ${creditsDebited}`,
          apiCostMicros: sql`${userBillingCycles.apiCostMicros} + ${input.apiCostMicros}`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(userBillingCycles.id, cycle.id),
            sql`${userBillingCycles.creditsTotal} - ${userBillingCycles.creditsUsed} >= ${creditsDebited}`
          )
        )
        .returning({ creditsTotal: userBillingCycles.creditsTotal, creditsUsed: userBillingCycles.creditsUsed });

      const after = updated[0];
      if (!after) {
        const [current] = await tx
          .select({ creditsTotal: userBillingCycles.creditsTotal, creditsUsed: userBillingCycles.creditsUsed })
          .from(userBillingCycles)
          .where(eq(userBillingCycles.id, cycle.id))
          .limit(1);
        throw new InsufficientCreditsRollback(
          creditsDebited,
          current ? Math.max(0, current.creditsTotal - current.creditsUsed) : 0
        );
      }

      return {
        ok: true,
        creditsDebited,
        remainingCredits: Math.max(0, after.creditsTotal - after.creditsUsed),
      };
    });
  } catch (error) {
    if (error instanceof InsufficientCreditsRollback) {
      return { ok: false, creditsDebited: error.creditsDebited, remainingCredits: error.remainingCredits };
    }
    throw error;
  }
}

/**
 * Refunds a usage debit exactly once (review #11 refund policy: only when the provider
 * definitively did not deliver). Inserts a `refund` ledger row keyed by the same
 * platform_message_id and gives the credits back to the debited cycle, in one transaction.
 * Returns the refunded credits (0 if nothing was debited or it was already refunded).
 */
type BillingTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function refundUsageDebit(debitKey: string, reason: string, tx?: BillingTransaction): Promise<number> {
  const refundInTransaction = async (client: BillingTransaction): Promise<number> => {
    const [usage] = await client
      .select({
        userId: billingLedger.userId,
        billingCycleId: billingLedger.billingCycleId,
        creditsDelta: billingLedger.creditsDelta,
        igAccountId: billingLedger.igAccountId,
        threadKey: billingLedger.threadKey,
      })
      .from(billingLedger)
      .where(and(eq(billingLedger.eventType, 'usage'), eq(billingLedger.platformMessageId, debitKey)))
      .limit(1);
    const credits = Math.abs(usage?.creditsDelta ?? 0);
    if (!usage || credits === 0) return 0;

    const refund = await client
      .insert(billingLedger)
      .values({
        userId: usage.userId,
        billingCycleId: usage.billingCycleId,
        eventType: 'refund',
        creditsDelta: credits,
        apiCostMicros: 0, // the API cost was really incurred; only the user's credits come back
        platformMessageId: debitKey,
        igAccountId: usage.igAccountId,
        threadKey: usage.threadKey,
        metadata: { reason },
      })
      .onConflictDoNothing({ target: [billingLedger.eventType, billingLedger.platformMessageId] })
      .returning({ id: billingLedger.id });
    if (refund.length === 0) return 0;

    await client
      .update(userBillingCycles)
      .set({
        creditsUsed: sql`greatest(0, ${userBillingCycles.creditsUsed} - ${credits})`,
        updatedAt: new Date(),
      })
      .where(eq(userBillingCycles.id, usage.billingCycleId));
    return credits;
  };
  return tx ? refundInTransaction(tx) : db.transaction(refundInTransaction);
}

export async function getUserMessageStats(userId: string): Promise<{ received: number; sent: number }> {
  const connections = await db
    .select({ igAccountId: instagramConnections.igAccountId })
    .from(instagramConnections)
    .where(eq(instagramConnections.userId, userId));

  const accountIds = connections.map((row) => row.igAccountId).filter(Boolean);
  if (accountIds.length === 0) {
    return { received: 0, sent: 0 };
  }

  const incoming = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(instagramMessages)
    .where(and(eq(instagramMessages.direction, 'incoming'), inArray(instagramMessages.igAccountId, accountIds)));

  const outgoing = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(instagramMessages)
    .where(and(eq(instagramMessages.direction, 'outgoing'), inArray(instagramMessages.igAccountId, accountIds)));

  return {
    received: incoming[0]?.count ?? 0,
    sent: outgoing[0]?.count ?? 0,
  };
}

export async function refreshUserEntitlementFromSubscription(userId: string): Promise<{
  plan: BillingPlan;
  isPro: boolean;
  status: string;
  currentPeriodEnd: Date | null;
}> {
  const rows = await db
    .select({
      plan: subscriptions.plan,
      status: subscriptions.status,
      currentPeriodEnd: subscriptions.currentPeriodEnd,
    })
    .from(subscriptions)
    .where(entitledSubscriptionWhere(userId, new Date()))
    .orderBy(desc(subscriptions.currentPeriodEnd), desc(subscriptions.createdAt))
    .limit(1);

  const row = rows[0];
  if (!row || !row.currentPeriodEnd) {
    return { plan: 'free', isPro: false, status: 'free', currentPeriodEnd: null };
  }

  const plan = normalizePlan(row.plan);
  return {
    plan,
    isPro: plan === 'pro' || plan === 'max' || plan === 'enterprise',
    status: row.status,
    currentPeriodEnd: new Date(row.currentPeriodEnd),
  };
}
