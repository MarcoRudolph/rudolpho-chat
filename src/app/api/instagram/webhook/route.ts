import { NextRequest, NextResponse } from 'next/server';
import { enqueueInstagramDm } from '@/lib/instagram/dmQueue';
import {
  getConnectionByAccountId,
  recordInstagramMessage,
  type StoredMessageInput,
} from '@/lib/instagram/dmPipeline';
import { describeDbError } from '@/lib/db/describeDbError';
import { verifyInstagramWebhookChallenge } from '@/lib/instagram/webhookVerify';
import { resolveInstagramAppSecret, verifyInstagramWebhookSignature } from '@/lib/instagram/webhookSignature';

export const runtime = 'nodejs';

type InstagramWebhookPayload = {
  object?: string;
  entry?: Array<{
    id?: string;
    time?: number;
    messaging?: InstagramMessagingEvent[];
    changes?: InstagramChangeEvent[];
  }>;
};

type InstagramMessagingEvent = {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: { mid?: string; text?: string };
};

type InstagramCommentValue = {
  id?: string;
  text?: string;
  created_time?: number | string;
  from?: { id?: string; username?: string };
  media?: { id?: string };
  media_id?: string;
  post_id?: string;
};

type InstagramChangeEvent = {
  field?: string;
  value?: InstagramCommentValue;
};

function parseTimestamp(input: number | string | undefined, fallbackMs?: number): string {
  const parsed = Number(input ?? fallbackMs ?? Date.now());
  if (!Number.isFinite(parsed)) {
    return new Date().toISOString();
  }
  const millis = parsed < 1_000_000_000_000 ? parsed * 1000 : parsed;
  return new Date(millis).toISOString();
}

function mapMessagingEvent(igAccountId: string, event: InstagramMessagingEvent): StoredMessageInput {
  const senderId = event.sender?.id || null;
  const recipientId = event.recipient?.id || null;
  const participantIgId = senderId === igAccountId ? recipientId : senderId;
  const threadKey = `dm:${participantIgId || senderId || recipientId || 'unknown'}`;
  const platformMessageId =
    event.message?.mid ||
    `dm-${igAccountId}-${event.timestamp || Date.now()}-${senderId || 'unknown'}-${recipientId || 'unknown'}`;
  const direction: StoredMessageInput['direction'] =
    senderId && senderId === igAccountId ? 'outgoing' : senderId ? 'incoming' : 'unknown';

  return {
    igAccountId,
    threadKey,
    platformMessageId,
    messageKind: 'dm',
    direction,
    senderIgId: senderId,
    recipientIgId: recipientId,
    messageText: event.message?.text || null,
    sentAt: parseTimestamp(event.timestamp),
    rawPayload: event,
    participantIgId: participantIgId || null,
  };
}

function mapCommentChange(
  igAccountId: string,
  entryTimestamp: number | undefined,
  change: InstagramChangeEvent
): StoredMessageInput | null {
  if (change.field !== 'comments' || !change.value) {
    return null;
  }

  const value = change.value;
  const senderId = value.from?.id || null;
  const mediaId = value.media?.id || value.media_id || value.post_id || igAccountId;
  const platformMessageId = value.id || `comment-${igAccountId}-${entryTimestamp || Date.now()}`;
  const direction: StoredMessageInput['direction'] =
    senderId && senderId === igAccountId ? 'outgoing' : senderId ? 'incoming' : 'unknown';

  return {
    igAccountId,
    threadKey: `comment:${mediaId}`,
    platformMessageId,
    messageKind: 'comment',
    direction,
    senderIgId: senderId,
    recipientIgId: igAccountId,
    messageText: value.text || null,
    sentAt: parseTimestamp(value.created_time, entryTimestamp),
    rawPayload: change,
    participantIgId: senderId,
  };
}

/**
 * Handles Meta webhook verification handshake.
 * Meta expects the raw challenge string as plain text on success.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);

  const mode = searchParams.get('hub.mode');
  const verifyToken = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');

  const verification = verifyInstagramWebhookChallenge({
    mode,
    verifyToken,
    challenge,
  });

  console.log('Instagram webhook verification request', {
    mode: mode || null,
    hasVerifyToken: Boolean(verifyToken),
    hasChallenge: Boolean(challenge),
    tokenSource: verification.tokenSource,
  });

  if (verification.ok) {
    console.log('Instagram webhook verification succeeded', {
      tokenSource: verification.tokenSource,
    });
    return new NextResponse(verification.challenge, {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  if (verification.reason === 'missing_server_verify_token') {
    console.error('Instagram webhook verification failed: missing server verify token');
    return NextResponse.json(
      { error: 'Webhook verify token is not configured on server' },
      { status: verification.status }
    );
  }

  console.error('Instagram webhook verification failed: token mismatch or invalid mode', {
    mode: mode || null,
    tokenSource: verification.tokenSource,
    tokenMatch: verification.tokenMatch,
    hasChallenge: verification.hasChallenge,
  });
  return NextResponse.json({ error: 'Webhook verification failed' }, { status: verification.status });
}

/**
 * Receives signed Instagram webhook events, stores them and queues incoming DMs for a reply.
 *
 * 200: every event was stored, was a duplicate, or belongs to an account nobody linked (dropped:
 *      a redelivery could not succeed either, and repeated failures can cost the subscription).
 * 503: the database failed, so Meta must redeliver.
 */
export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text();
    const signature = request.headers.get('x-hub-signature-256');
    const appSecret = resolveInstagramAppSecret();

    console.log('Instagram webhook POST received', {
      hasSignature: Boolean(signature),
      hasAppSecret: Boolean(appSecret),
      rawBodyLength: rawBody.length,
    });

    // Fail closed: every POST must carry a valid signature before anything is parsed or written.
    const signatureCheck = await verifyInstagramWebhookSignature(rawBody, signature, appSecret);
    if (!signatureCheck.ok) {
      if (signatureCheck.reason === 'missing_app_secret') {
        console.error('Instagram webhook rejected: app secret is not configured on server');
        return NextResponse.json({ error: 'Webhook signature secret is not configured' }, { status: 500 });
      }
      console.error('Instagram webhook signature validation failed', {
        reason: signatureCheck.reason,
        rawBodyLength: rawBody.length,
      });
      return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 });
    }

    const payload = JSON.parse(rawBody) as InstagramWebhookPayload;
    const entrySummaries = (payload.entry || []).slice(0, 5).map((entry) => ({
      igAccountId: String(entry.id || 'unknown'),
      messagingCount: entry.messaging?.length || 0,
      changesCount: entry.changes?.length || 0,
      hasMessaging: Array.isArray(entry.messaging),
      hasChanges: Array.isArray(entry.changes),
    }));

    console.log('Instagram webhook payload summary', {
      object: payload.object || 'unknown',
      entryCount: payload.entry?.length || 0,
      entrySummaries,
    });

    const eventType = payload.object || 'unknown';
    const events: StoredMessageInput[] = [];

    for (const entry of payload.entry || []) {
      const igAccountId = String(entry.id || 'unknown');

      for (const event of entry.messaging || []) {
        events.push(mapMessagingEvent(igAccountId, event));
      }

      for (const change of entry.changes || []) {
        const mapped = mapCommentChange(igAccountId, entry.time, change);
        if (mapped) {
          events.push(mapped);
        }
      }
    }

    const linkedAccountIds = new Set<string>();
    const unlinkedAccountIds = new Set<string>();
    try {
      for (const igAccountId of new Set(events.map((event) => event.igAccountId))) {
        const connection = await getConnectionByAccountId(igAccountId);
        (connection ? linkedAccountIds : unlinkedAccountIds).add(igAccountId);
      }
    } catch (error) {
      console.error('Instagram webhook could not look up linked accounts', { errors: describeDbError(error) });
      return NextResponse.json({ received: false }, { status: 503 });
    }
    const linkedEvents = events.filter((event) => linkedAccountIds.has(event.igAccountId));
    if (unlinkedAccountIds.size > 0) {
      console.warn('Instagram webhook dropped events for unlinked accounts', {
        igAccountIds: [...unlinkedAccountIds],
        droppedCount: events.length - linkedEvents.length,
      });
    }

    let storedCount = 0;
    let duplicateCount = 0;
    let storeErrorCount = 0;
    let enqueuedCount = 0;
    let enqueueErrorCount = 0;
    const storeFailures: Array<{ platformMessageId: string; igAccountId: string; threadKey: string; error?: string }> = [];

    for (const event of linkedEvents) {
      const { inserted, threadState, reason, errorMessage } = await recordInstagramMessage(event);
      if (inserted) {
        storedCount += 1;
      } else if (reason === 'duplicate') {
        duplicateCount += 1;
      } else {
        storeErrorCount += 1;
        storeFailures.push({
          platformMessageId: event.platformMessageId,
          igAccountId: event.igAccountId,
          threadKey: event.threadKey,
          error: errorMessage,
        });
        console.error('Instagram webhook failed to persist event', {
          platformMessageId: event.platformMessageId,
          igAccountId: event.igAccountId,
          threadKey: event.threadKey,
          reason,
          error: errorMessage,
        });
      }

      const isIncomingDm =
        event.messageKind === 'dm' && event.direction === 'incoming' && typeof event.messageText === 'string';

      // Enqueue for new AND duplicate deliveries: the enqueue is idempotent (unique on
      // platform message ID), so a redelivery restores a job whose earlier enqueue failed.
      if (isIncomingDm && (inserted || reason === 'duplicate')) {
        try {
          if (await enqueueInstagramDm(event, threadState)) {
            enqueuedCount += 1;
          }
        } catch (error) {
          enqueueErrorCount += 1;
          console.error('Instagram webhook failed to enqueue DM for processing', {
            platformMessageId: event.platformMessageId,
            igAccountId: event.igAccountId,
            threadKey: event.threadKey,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    console.log('Instagram webhook received', {
      eventType,
      eventCount: events.length,
      storedCount,
      duplicateCount,
      storeErrorCount,
      enqueuedCount,
      enqueueErrorCount,
      dmCount: events.filter((item) => item.messageKind === 'dm').length,
      commentCount: events.filter((item) => item.messageKind === 'comment').length,
      entryCount: payload.entry?.length || 0,
    });

    // Persist/enqueue failures are retryable: answer 503 so Meta redelivers. Already
    // stored events dedupe on redelivery and their jobs are (re)created idempotently.
    const retryable = storeErrorCount > 0 || enqueueErrorCount > 0;

    return NextResponse.json({
      received: !retryable,
      events: events.length,
      stored: storedCount,
      duplicates: duplicateCount,
      storeErrors: storeErrorCount,
      enqueued: enqueuedCount,
      enqueueErrors: enqueueErrorCount,
      storeFailures: storeFailures.slice(0, 3),
    }, { status: retryable ? 503 : 200 });
  } catch (error) {
    console.error('Instagram webhook parse error:', error);
    return NextResponse.json({ error: 'Invalid webhook payload' }, { status: 400 });
  }
}
