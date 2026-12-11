import { randomUUID } from 'node:crypto';
import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from '@/drizzle';
import { billingLedger, userBillingCycles } from '@/drizzle/schema/billing';
import { BILLING_PLAN_CONFIG, normalizePlan, type BillingPlan } from './plans';
import { ensureBillingCycle } from './service';
import { personaUsageKey } from '@/lib/persona/personaGenerationConstants';

// Defined in a client-safe module (the prompt form uses the limit); re-exported for server callers.
export { PERSONA_PROMPT_MAX_CHARS, personaUsageKey } from '@/lib/persona/personaGenerationConstants';

/**
 * Durable per-user quota for /api/generate-persona (review #7).
 *
 * Stored in billing_ledger (event_type 'persona_generation', 0 credits), so it holds
 * across serverless instances and restarts — unlike an in-memory limiter. The actual
 * OpenAI cost is debited afterwards via recordUsageDebit with platformMessageId
 * `persona:<reservationId>`, so generations also draw on the plan's credit budget.
 */

const WINDOW_MS = 24 * 60 * 60 * 1000;

export const PERSONA_GENERATIONS_PER_DAY: Record<BillingPlan, number> = {
  free: 5,
  pro: 20,
  max: 50,
  enterprise: 50,
};

export type PersonaReservation =
  | { ok: true; reservationId: string; plan: BillingPlan }
  | { ok: false; reason: 'rate_limited'; limit: number; plan: BillingPlan }
  | { ok: false; reason: 'insufficient_credits'; remainingCredits: number; requiredCredits: number };

export async function reservePersonaGeneration(userId: string): Promise<PersonaReservation> {
  const cycle = await ensureBillingCycle(userId);
  const plan = normalizePlan(cycle.plan);
  const limit = PERSONA_GENERATIONS_PER_DAY[plan];

  return db.transaction(async (tx) => {
    // Serialize this user's reservations so concurrent requests cannot exceed the limit.
    const [locked] = await tx
      .select({ creditsTotal: userBillingCycles.creditsTotal, creditsUsed: userBillingCycles.creditsUsed })
      .from(userBillingCycles)
      .where(eq(userBillingCycles.id, cycle.id))
      .for('update');

    const remainingCredits = locked ? Math.max(0, locked.creditsTotal - locked.creditsUsed) : 0;
    const requiredCredits = BILLING_PLAN_CONFIG[plan].estimatedMinCreditsToSend;
    if (remainingCredits < requiredCredits) {
      return { ok: false as const, reason: 'insufficient_credits' as const, remainingCredits, requiredCredits };
    }

    const [{ used } = { used: 0 }] = await tx
      .select({ used: sql<number>`count(*)::int` })
      .from(billingLedger)
      .where(
        and(
          eq(billingLedger.userId, userId),
          eq(billingLedger.eventType, 'persona_generation'),
          gt(billingLedger.createdAt, new Date(Date.now() - WINDOW_MS))
        )
      );

    if (used >= limit) {
      return { ok: false as const, reason: 'rate_limited' as const, limit, plan };
    }

    const reservationId = randomUUID();
    await tx.insert(billingLedger).values({
      userId,
      billingCycleId: cycle.id,
      eventType: 'persona_generation',
      creditsDelta: 0,
      apiCostMicros: 0,
      platformMessageId: personaUsageKey(reservationId),
      metadata: { reason: 'persona_generation_reservation' },
    });

    return { ok: true as const, reservationId, plan };
  });
}
