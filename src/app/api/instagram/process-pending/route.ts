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

export const runtime = 'nodejs';

const BATCH_SIZE = 10;

/**
 * POST /api/instagram/process-pending
 * Protected by x-cron-secret or Authorization: Bearer <CRON_SECRET>.
 * Re-enqueues orphaned DMs, then processes up to 10 DUE jobs (due time fixed at enqueue). Each job is claimed atomically
 * with a lease (see lib/queue/pendingJobs), so overlapping runs cannot double-send and
 * crashed jobs are retried after the lease expires.
 */
export async function POST(request: NextRequest) {
  const cronSecret = process.env.INSTAGRAM_CRON_SECRET || process.env.CRON_SECRET;
  const headerSecret =
    request.headers.get('x-cron-secret') ||
    request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');

  if (!cronSecret || headerSecret !== cronSecret) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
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
