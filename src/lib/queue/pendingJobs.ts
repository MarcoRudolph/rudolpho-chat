import { sql } from 'drizzle-orm';
import { db } from '@/drizzle';

/**
 * Lease-based claiming for the `*_dm_pending` queues (review finding #8).
 *
 * - A job is claimed with ONE conditional UPDATE; concurrent processors cannot both win.
 * - The claim takes a lease (`locked_until`). If the worker crashes, the row becomes
 *   claimable again after the lease expires — no stranded `processing` rows.
 * - `attempts` is bumped on every claim; after JOB_MAX_ATTEMPTS the job is failed.
 * - Finishing is fenced on the claim's attempt number, so a worker whose lease expired
 *   and was re-claimed cannot overwrite the newer claim's outcome.
 * - Before processing ANY claimed job, the caller checks whether a reply was already
 *   recorded for the inbound message (covers re-claims after a crash, including legacy
 *   rows stranded in 'processing' before leases existed) and, if so, completes without sending.
 * - Each job has ONE due time (`process_after_at`), fixed at enqueue (review #13). Candidates
 *   are selected by due time, so not-yet-due rows never occupy a batch.
 * - `process` may throw RetryLater to put the job back in the queue with a backoff instead of
 *   failing it (e.g. a provider rate limit). JOB_MAX_ATTEMPTS still bounds the total.
 */

export type PendingTableName = 'instagram_dm_pending' | 'telegram_dm_pending';

/** Must comfortably exceed one job's runtime (AI generation + send with retries). */
export const JOB_LEASE_SECONDS = 300;
export const JOB_MAX_ATTEMPTS = 3;

export type JobClaim = { id: string; attempts: number };

/** Thrown by a job processor to re-queue the job after `delaySeconds` instead of failing it. */
export class RetryLater extends Error {
  constructor(message: string, readonly delaySeconds = 60) {
    super(message);
    this.name = 'RetryLater';
  }
}

/** Random due time inside the persona's delay window (minutes), decided once at enqueue. */
export function dueTimeFromDelay(bounds: { delayMin: number; delayMax: number }, now = Date.now()): Date {
  const { delayMin, delayMax } = bounds;
  const minutes = delayMin >= delayMax ? delayMin : delayMin + Math.random() * (delayMax - delayMin);
  return new Date(now + Math.max(0, minutes) * 60 * 1000);
}

export async function claimPendingJob(table: PendingTableName, id: string): Promise<JobClaim | null> {
  const result = await db.execute<{ attempts: number }>(sql`
    UPDATE ${sql.identifier(table)}
       SET status = 'processing',
           locked_until = now() + make_interval(secs => ${JOB_LEASE_SECONDS}),
           attempts = attempts + 1
     WHERE id = ${id}
       AND (
         (status = 'pending' AND process_after_at <= now())
         OR (status = 'processing' AND (locked_until IS NULL OR locked_until < now()))
       )
     RETURNING attempts
  `);
  const row = result.rows[0];
  return row ? { id, attempts: Number(row.attempts) } : null;
}

export async function finishPendingJob(
  table: PendingTableName,
  claim: JobClaim,
  outcome: { status: 'done' | 'failed'; errorMessage?: string | null }
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE ${sql.identifier(table)}
       SET status = ${outcome.status},
           error_message = ${outcome.errorMessage ?? null},
           processed_at = now(),
           locked_until = NULL
     WHERE id = ${claim.id}
       AND status = 'processing'
       AND attempts = ${claim.attempts}
  `);
  return (result.rowCount ?? 0) > 0;
}

/** Puts a claimed job back to `pending`, due again after `delaySeconds`. Fenced like finish. */
export async function requeuePendingJob(
  table: PendingTableName,
  claim: JobClaim,
  delaySeconds: number,
  errorMessage: string
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE ${sql.identifier(table)}
       SET status = 'pending',
           process_after_at = now() + make_interval(secs => ${Math.max(0, delaySeconds)}),
           locked_until = NULL,
           error_message = ${errorMessage}
     WHERE id = ${claim.id}
       AND status = 'processing'
       AND attempts = ${claim.attempts}
  `);
  return (result.rowCount ?? 0) > 0;
}

export type BatchCounts = {
  processed: number;
  failed: number;
  retried: number;
  contended: number;
  reconciled: number;
};

/**
 * Runs one batch of already-due candidates. `alreadyReplied` reconciles a previous attempt
 * that may have sent before crashing; `process` does the work.
 */
export async function runPendingBatch<Row extends { id: string }>(opts: {
  table: PendingTableName;
  rows: Row[];
  label: string;
  alreadyReplied: (row: Row) => Promise<boolean>;
  process: (row: Row) => Promise<void>;
}): Promise<BatchCounts> {
  const counts: BatchCounts = { processed: 0, failed: 0, retried: 0, contended: 0, reconciled: 0 };

  for (const row of opts.rows) {
    const claim = await claimPendingJob(opts.table, row.id);
    if (!claim) {
      counts.contended += 1; // another processor owns it
      continue;
    }

    if (claim.attempts > JOB_MAX_ATTEMPTS) {
      await finishPendingJob(opts.table, claim, {
        status: 'failed',
        errorMessage: `max attempts (${JOB_MAX_ATTEMPTS}) exceeded`,
      });
      counts.failed += 1;
      continue;
    }

    try {
      if (await opts.alreadyReplied(row)) {
        await finishPendingJob(opts.table, claim, {
          status: 'done',
          errorMessage: 'reconciled: reply already recorded by a previous attempt',
        });
        counts.reconciled += 1;
        continue;
      }

      await opts.process(row);
      await finishPendingJob(opts.table, claim, { status: 'done' });
      counts.processed += 1;
    } catch (error) {
      if (error instanceof RetryLater && claim.attempts < JOB_MAX_ATTEMPTS) {
        await requeuePendingJob(opts.table, claim, error.delaySeconds, `retry: ${error.message}`);
        counts.retried += 1;
        console.warn(`${opts.label} job re-queued`, { id: row.id, attempts: claim.attempts, error: error.message });
        continue;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      await finishPendingJob(opts.table, claim, { status: 'failed', errorMessage });
      counts.failed += 1;
      console.error(`${opts.label} job failed`, { id: row.id, attempts: claim.attempts, error: errorMessage });
    }
  }

  return counts;
}
