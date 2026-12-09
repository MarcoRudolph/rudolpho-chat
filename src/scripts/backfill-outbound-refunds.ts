/**
 * One-off backfill for Hermes defect #1: outbound replies that ended `failed` / `cancelled`
 * while still charged (crashes before failAndRefund became one transaction).
 *
 * Proof of "charged, not refunded" comes from billing_ledger (a `usage` row for debit_key and
 * no `refund` row), not from outbound_replies.refunded_at.
 *
 *   npm run ops:backfill-refunds              # dry-run: count + list, changes nothing
 *   npm run ops:backfill-refunds -- --apply   # refund each row in its own transaction
 *
 * Safe to repeat: refundUsageDebit is idempotent (unique (event_type, platform_message_id)).
 * Also REPORTS (never changes) `staged` rows older than 24h that carry an unrefunded debit:
 * the pipelines can return before deliverOutboundReply (missing connection/persona), leaving a
 * retried, debited row parked. Those need a human decision.
 *
 * Reads POSTGRES_URL from the environment, else from ./.env.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { and, eq, inArray, sql } from 'drizzle-orm';

function loadEnvFallback() {
  if (process.env.POSTGRES_URL) return;
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
    const match = line.match(/^POSTGRES_URL=(.*)$/);
    if (match?.[1]) process.env.POSTGRES_URL = match[1].trim().replace(/^["']|["']$/g, '');
  }
}

type Candidate = {
  id: string;
  platform: string;
  status: string;
  user_id: string;
  debit_key: string;
  credits: number;
  updated_at: string;
};

const unrefundedDebit = (statusFilter: ReturnType<typeof sql>) => sql`
  SELECT o.id, o.platform, o.status, o.user_id, o.debit_key, abs(u.credits_delta)::int AS credits,
         o.updated_at::text AS updated_at
  FROM outbound_replies o
  JOIN billing_ledger u ON u.event_type = 'usage' AND u.platform_message_id = o.debit_key
  WHERE ${statusFilter}
    AND u.credits_delta <> 0
    AND NOT EXISTS (
      SELECT 1 FROM billing_ledger r WHERE r.event_type = 'refund' AND r.platform_message_id = o.debit_key
    )
  ORDER BY o.updated_at`;

async function main() {
  loadEnvFallback();
  const apply = process.argv.includes('--apply');
  const target = process.env.POSTGRES_URL ? new URL(process.env.POSTGRES_URL) : null;
  if (!target) throw new Error('POSTGRES_URL not set');
  console.log(`[backfill] target ${target.hostname}:${target.port}${target.pathname} mode=${apply ? 'APPLY' : 'dry-run'}`);

  // Imported after env is in place: @/drizzle resolves POSTGRES_URL lazily, but keep the order explicit.
  const { db } = await import('@/drizzle');
  const { outboundReplies } = await import('@/drizzle/schema/outbound');
  const { refundRowInTx } = await import('@/lib/outbound/outboundReplies');

  const rows = (await db.execute(unrefundedDebit(sql`o.status IN ('failed', 'cancelled')`))).rows as Candidate[];
  const parked = (
    await db.execute(unrefundedDebit(sql`o.status = 'staged' AND o.updated_at < now() - interval '24 hours'`))
  ).rows as Candidate[];

  const total = rows.reduce((sum, r) => sum + r.credits, 0);
  console.log(`[backfill] ${rows.length} failed/cancelled row(s) charged without refund, ${total} credit(s)`);
  for (const r of rows) {
    console.log(`  ${r.id} ${r.platform} ${r.status} user=${r.user_id} debit_key=${r.debit_key} credits=${r.credits} updated=${r.updated_at}`);
  }
  console.log(`[backfill] ${parked.length} staged row(s) >24h old with an unrefunded debit (report only, not changed)`);
  for (const r of parked) {
    console.log(`  ${r.id} ${r.platform} user=${r.user_id} debit_key=${r.debit_key} credits=${r.credits} updated=${r.updated_at}`);
  }

  if (!apply) {
    console.log('[backfill] dry-run: nothing changed. Re-run with --apply to refund.');
    return;
  }

  let refundedRows = 0;
  let refundedCredits = 0;
  for (const candidate of rows) {
    const credits = await db.transaction(async (tx) => {
      // Lock and re-check: only terminal non-delivered rows are refundable.
      const [row] = await tx
        .select()
        .from(outboundReplies)
        .where(and(eq(outboundReplies.id, candidate.id), inArray(outboundReplies.status, ['failed', 'cancelled'])))
        .for('update');
      if (!row) return 0;
      return refundRowInTx(tx, row, `backfill_${row.status}`);
    });
    if (credits > 0) {
      refundedRows += 1;
      refundedCredits += credits;
    }
  }
  console.log(`[backfill] refunded ${refundedRows} row(s), ${refundedCredits} credit(s)`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('[backfill] failed:', error);
    process.exit(1);
  });
