import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '@/drizzle';
import { billingLedger, userBillingCycles } from '@/drizzle/schema/billing';
import { outboundReplies } from '@/drizzle/schema/outbound';
import { users } from '@/drizzle/schema/users';
import { isDmAutorespondEnabled } from '@/lib/autorespond/settings';
import { describeDbError } from '@/lib/db/describeDbError';
import { renderCreditNoticeEmail, type CreditNoticeStage } from '@/lib/email/creditNoticeEmail';
import { sendEmail, type EmailSender } from '@/lib/email/sendEmail';
import type { OutboundOutcome, OutboundPlatform } from '@/lib/outbound/outboundReplies';
import { BILLING_PLAN_CONFIG, creditsToDebit, normalizePlan, type BillingPlan } from './plans';
import { ensureBillingCycle } from './service';

/**
 * Tells the user by e-mail that the credits run low (`low`) or no longer suffice for a reply
 * (`empty`). Each stage goes out at most once per billing cycle.
 *
 * A notice is claimed in `billing_ledger` (event `credit_notice`) before it is sent and settled
 * afterwards. `metadata.status`:
 *
 *   sending    claimed, result open. After the lease the next DM retries with the same key.
 *   sent       accepted by Resend.
 *   uncertain  open for longer than Resend remembers the key: never sent again.
 */

const LOW_CREDITS_SHARE = 0.1;
const EVENT_TYPE = 'credit_notice';
const LEASE_MS = 120_000;
/** More than the two requests of one e-mail can take (10 s each). */
const MIN_LEASE_LEFT_MS = 30_000;
/** Resend keeps an idempotency key for 24 hours. */
const RETRY_WINDOW_MS = 23 * 3_600_000;

type NoticeMetadata = {
  status: 'sending' | 'sent' | 'uncertain';
  /** Id of the run that owns the claim; every later write requires it. */
  claim: string;
  leaseUntil: string;
  /** The sender that may already have been accepted. */
  sender: EmailSender;
};

type Claim = {
  rowId: string;
  claim: string;
  leaseUntil: number;
  stage: CreditNoticeStage;
  sender: EmailSender;
  isRetry: boolean;
  plan: BillingPlan;
  creditsRemaining: number;
  creditsTotal: number;
  periodEnd: Date;
};

export function creditNoticeStage(input: {
  plan: BillingPlan;
  creditsTotal: number;
  creditsUsed: number;
  /** Price of the reply whose debit was refused; 0 = no refused reply. */
  refusedCredits: number;
}): CreditNoticeStage | null {
  const remaining = Math.max(0, input.creditsTotal - input.creditsUsed);
  const required = BILLING_PLAN_CONFIG[input.plan].estimatedMinCreditsToSend;
  if (remaining < Math.max(required, input.refusedCredits)) return 'empty';
  if (remaining <= input.creditsTotal * LOW_CREDITS_SHARE) return 'low';
  return null;
}

function stageOfCycle(cycle: typeof userBillingCycles.$inferSelect, refusedCredits: number) {
  return creditNoticeStage({
    plan: normalizePlan(cycle.plan),
    creditsTotal: cycle.creditsTotal,
    creditsUsed: cycle.creditsUsed,
    refusedCredits,
  });
}

async function loadRefusedCredits(platform: OutboundPlatform, sourceMessageId: string): Promise<number> {
  const [reply] = await db
    .select({ usage: outboundReplies.usage })
    .from(outboundReplies)
    .where(and(eq(outboundReplies.platform, platform), eq(outboundReplies.sourceMessageId, sourceMessageId)))
    .limit(1);
  return reply ? creditsToDebit(Number((reply.usage as { apiCostMicros?: unknown }).apiCostMicros)) : 0;
}

const mergeMetadata = (patch: Partial<NoticeMetadata>): SQL =>
  sql`${billingLedger.metadata} || ${JSON.stringify(patch)}::jsonb`;

const noticeKey = (stage: CreditNoticeStage, cycleId: string) => `${EVENT_TYPE}:${stage}:${cycleId}`;

/**
 * Decides under the lock of the cycle row whether this run may send, and which stage. The lock
 * serializes both stages, both platforms and the debits of the cycle; nothing read earlier counts.
 */
async function claimCreditNotice(cycleId: string, refusedCredits: number): Promise<Claim | null> {
  const decision = await db.transaction(async (tx) => {
    const [cycle] = await tx
      .select()
      .from(userBillingCycles)
      .where(eq(userBillingCycles.id, cycleId))
      // Not 'update': that would block the foreign-key locks of ledger inserts.
      .for('no key update');
    const stage = cycle ? stageOfCycle(cycle, refusedCredits) : null;
    if (!cycle || !stage) return null;

    const rows = await tx
      .select({
        id: billingLedger.id,
        key: billingLedger.platformMessageId,
        metadata: billingLedger.metadata,
        createdAt: billingLedger.createdAt,
      })
      .from(billingLedger)
      .where(
        and(
          eq(billingLedger.eventType, EVENT_TYPE),
          inArray(billingLedger.platformMessageId, [noticeKey('low', cycleId), noticeKey('empty', cycleId)])
        )
      );
    const now = Date.now();
    const metadataOf = (row: (typeof rows)[number]) => row.metadata as NoticeMetadata;
    const inProgress = rows.some(
      (row) => metadataOf(row).status === 'sending' && Date.parse(metadataOf(row).leaseUntil) > now
    );
    if (inProgress) return null;
    if (stage === 'low' && rows.some((row) => row.key === noticeKey('empty', cycleId))) return null;

    const existing = rows.find((row) => row.key === noticeKey(stage, cycleId));
    if (existing && metadataOf(existing).status !== 'sending') return null;
    if (existing && now - existing.createdAt.getTime() >= RETRY_WINDOW_MS) {
      await tx
        .update(billingLedger)
        .set({ metadata: mergeMetadata({ status: 'uncertain' }) })
        .where(eq(billingLedger.id, existing.id));
      return { uncertain: { userId: cycle.userId, stage } };
    }

    const claim = randomUUID();
    const leaseUntil = now + LEASE_MS;
    const lease = { claim, leaseUntil: new Date(leaseUntil).toISOString() };
    let rowId = existing?.id;
    if (rowId) {
      await tx.update(billingLedger).set({ metadata: mergeMetadata(lease) }).where(eq(billingLedger.id, rowId));
    } else {
      const metadata: NoticeMetadata = { status: 'sending', sender: 'requested', ...lease };
      const [inserted] = await tx
        .insert(billingLedger)
        .values({
          userId: cycle.userId,
          billingCycleId: cycleId,
          eventType: EVENT_TYPE,
          platformMessageId: noticeKey(stage, cycleId),
          creditsDelta: 0,
          apiCostMicros: 0,
          metadata,
        })
        .returning({ id: billingLedger.id });
      if (!inserted) throw new Error('credit notice was not recorded');
      rowId = inserted.id;
    }

    const granted: Claim = {
      rowId,
      claim,
      leaseUntil,
      stage,
      sender: existing ? metadataOf(existing).sender : 'requested',
      isRetry: Boolean(existing),
      plan: normalizePlan(cycle.plan),
      creditsRemaining: Math.max(0, cycle.creditsTotal - cycle.creditsUsed),
      creditsTotal: cycle.creditsTotal,
      periodEnd: cycle.periodEnd,
    };
    return { granted };
  });

  if (decision?.uncertain) {
    console.warn('[credit-notice] result still open after 23 hours, not sent again', decision.uncertain);
  }
  return decision?.granted ?? null;
}

const ownedBy = (claim: Claim) =>
  and(eq(billingLedger.id, claim.rowId), sql`${billingLedger.metadata}->>'claim' = ${claim.claim}`);

/** Sends a claimed notice and settles the claim. Returns whether Resend accepted it. */
async function deliverCreditNotice(
  claim: Claim,
  recipient: { userId: string; email: string; locale: string | null; personaName: unknown }
): Promise<boolean> {
  // A run that was paused must not send after another one has taken over.
  if (claim.leaseUntil - Date.now() < MIN_LEASE_LEFT_MS) return false;

  const result = await sendEmail({
    ...renderCreditNoticeEmail({
      stage: claim.stage,
      locale: recipient.locale,
      personaName: recipient.personaName,
      creditsRemaining: claim.creditsRemaining,
      creditsTotal: claim.creditsTotal,
      periodEnd: claim.periodEnd,
      canUpgrade: claim.plan === 'free' || claim.plan === 'pro',
    }),
    to: recipient.email,
    idempotencyKey: `${EVENT_TYPE}:${claim.rowId}`,
    firstSender: claim.sender,
    beforeFallback: async () => {
      const updated = await db
        .update(billingLedger)
        .set({ metadata: mergeMetadata({ sender: 'fallback' }) })
        .where(ownedBy(claim))
        .returning({ id: billingLedger.id });
      if (updated.length === 0) throw new Error('credit notice claim was lost');
    },
  });

  if (result.kind === 'accepted') {
    await db.update(billingLedger).set({ metadata: mergeMetadata({ status: 'sent' }) }).where(ownedBy(claim));
    return true;
  }

  console.error('[credit-notice] failed', {
    userId: recipient.userId,
    stage: claim.stage,
    kind: result.kind,
    reason: result.reason,
  });
  // Nothing was sent: the next DM starts anew. A retry keeps its row, because the earlier attempt
  // may have been accepted.
  if (result.kind === 'rejected' && !claim.isRetry) {
    await db.delete(billingLedger).where(ownedBy(claim));
  }
  return false;
}

/** Called after each processed DM. Never throws: a failed notice must not fail the DM job. */
export async function sendCreditNoticeIfNeeded(input: {
  userId: string;
  personaName: unknown;
  outcome: OutboundOutcome;
  platform: OutboundPlatform;
  sourceMessageId: string;
}): Promise<void> {
  const { userId, personaName } = input;
  try {
    const cycle = await ensureBillingCycle(userId);
    const refusedCredits =
      input.outcome === 'cancelled_insufficient_credits'
        ? await loadRefusedCredits(input.platform, input.sourceMessageId)
        : 0;
    // This first look only saves work; the claim decides.
    if (!stageOfCycle(cycle, refusedCredits)) return;
    if (!(await isDmAutorespondEnabled(userId))) return;

    const [user] = await db
      .select({ email: users.email, locale: users.locale })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user?.email || user.email.endsWith('@placeholder.local')) return;
    const recipient = { userId, personaName, email: user.email, locale: user.locale };

    const claim = await claimCreditNotice(cycle.id, refusedCredits);
    if (!claim) return;
    const accepted = await deliverCreditNotice(claim, recipient);

    // A run that found `low` in progress has given way; the balance may have dropped meanwhile.
    if (accepted && claim.stage === 'low') {
      const next = await claimCreditNotice(cycle.id, refusedCredits);
      if (next) await deliverCreditNotice(next, recipient);
    }
  } catch (error) {
    console.error('[credit-notice] failed', { userId, error: describeDbError(error) });
  }
}
