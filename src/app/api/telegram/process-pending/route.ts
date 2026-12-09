import { NextRequest, NextResponse } from 'next/server';
import {
  processIncomingTelegram,
  type TelegramOrchestrationInput,
  type TelegramStoredMessageInput,
  type TelegramThreadState,
} from '@/lib/telegram/telegramPipeline';
import {
  enqueueOrphanedTelegramDms,
  selectTelegramPendingCandidates,
  telegramReplyRecorded,
} from '@/lib/telegram/telegramQueue';
import { runPendingBatch } from '@/lib/queue/pendingJobs';

export const runtime = 'nodejs';

const BATCH_SIZE = 10;

/**
 * POST /api/telegram/process-pending
 * Same auth as Instagram cron: x-cron-secret or Authorization: Bearer <CRON_SECRET>.
 * Same lease-based claiming and orphan reconciliation as the Instagram processor.
 */
export async function POST(request: NextRequest) {
  const cronSecret = process.env.TELEGRAM_CRON_SECRET || process.env.INSTAGRAM_CRON_SECRET || process.env.CRON_SECRET;
  const headerSecret =
    request.headers.get('x-cron-secret') ||
    request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');

  if (!cronSecret || headerSecret !== cronSecret) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const requeued = await enqueueOrphanedTelegramDms();
    const rows = await selectTelegramPendingCandidates(BATCH_SIZE);

    const counts = await runPendingBatch({
      table: 'telegram_dm_pending',
      rows,
      label: 'Telegram process-pending',
      alreadyReplied: (row) =>
        telegramReplyRecorded((row.inboundPayload as unknown as TelegramStoredMessageInput).platformMessageId),
      process: (row) =>
        processIncomingTelegram({
          inboundMessage: row.inboundPayload as unknown as TelegramStoredMessageInput,
          threadState: row.threadState as unknown as TelegramThreadState,
          updateKind: row.updateKind as TelegramOrchestrationInput['updateKind'],
        }),
    });

    return NextResponse.json({ ...counts, requeued, total: rows.length });
  } catch (error) {
    console.error('Telegram process-pending route error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal error' },
      { status: 500 }
    );
  }
}
