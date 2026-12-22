import { NextRequest, NextResponse } from 'next/server';
import {
  processIncomingDm,
  type StoredMessageInput,
  type ThreadState,
} from '@/lib/instagram/dmPipeline';
import {
  enqueueOrphanedInstagramDms,
  instagramReplyRecorded,
  selectInstagramPendingCandidates,
} from '@/lib/instagram/dmQueue';
import { runPendingBatch } from '@/lib/queue/pendingJobs';
import { describeDbError } from '@/lib/db/describeDbError';
import { refreshExpiringInstagramTokens } from '@/lib/instagram/accessToken';

export const runtime = 'nodejs';

const BATCH_SIZE = 10;
/** Token refresh runs in the first minutes of each hour; more than one, so a late cron run still hits it. */
const TOKEN_REFRESH_MINUTES = 5;

/**
 * POST /api/instagram/process-pending
 * Protected by x-cron-secret or Authorization: Bearer <CRON_SECRET>.
 * Re-enqueues orphaned DMs, then processes up to 10 DUE jobs (due time fixed at enqueue). Each job is claimed atomically
 * with a lease (see lib/queue/pendingJobs), so overlapping runs cannot double-send and
 * crashed jobs are retried after the lease expires.
 * In the first minutes of an hour it first renews Instagram tokens that expire soon.
 */
export async function POST(request: NextRequest) {
  const cronSecret = process.env.INSTAGRAM_CRON_SECRET || process.env.CRON_SECRET;
  const headerSecret =
    request.headers.get('x-cron-secret') ||
    request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');

  if (!cronSecret || headerSecret !== cronSecret) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Before the batch, so that neither its duration nor a failure can skip the refresh.
  if (new Date().getUTCMinutes() < TOKEN_REFRESH_MINUTES) {
    try {
      await refreshExpiringInstagramTokens();
    } catch (error) {
      console.error('Instagram token refresh run failed', { errors: describeDbError(error) });
    }
  }

  try {
    const requeued = await enqueueOrphanedInstagramDms();
    const rows = await selectInstagramPendingCandidates(BATCH_SIZE);

    const counts = await runPendingBatch({
      table: 'instagram_dm_pending',
      rows,
      label: 'Instagram process-pending',
      alreadyReplied: (row) =>
        instagramReplyRecorded((row.inboundPayload as unknown as StoredMessageInput).platformMessageId),
      process: (row) =>
        processIncomingDm({
          inboundMessage: row.inboundPayload as unknown as StoredMessageInput,
          threadState: row.threadState as unknown as ThreadState,
        }),
    });

    return NextResponse.json({ ...counts, requeued, total: rows.length });
  } catch (error) {
    console.error('Process-pending route error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal error' },
      { status: 500 }
    );
  }
}
