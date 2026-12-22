import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { db } from '@/drizzle';
import {
  instagramConnections,
  instagramDeliveryAudit,
  instagramMessages,
  instagramPromoAudit,
  instagramThreads,
} from '@/drizzle/schema/instagram';
import { estimateMessageCostMicros } from '@/lib/billing/openaiCost';
import { creditsFromCostMicros, getPersonaReplyMaxChars, normalizePlan } from '@/lib/billing/plans';
import { canAffordEstimatedMessage } from '@/lib/billing/service';
import { deliverOutboundReply } from '@/lib/outbound/outboundReplies';
import { isDmAutorespondEnabled } from '@/lib/autorespond/settings';
import {
  buildSystemPrompt,
  generateAiReply,
  getActivePersonaForUser,
  getDelayBoundsFromPersona,
} from '@/lib/persona/personaAi';
import { resolveActiveSkills } from '@/lib/persona/personaSkills';
import { getUserPlan } from '@/lib/subscription';
import { isInstagramConnectionUsable } from './connectionStatus';
import { decideProductLink } from './productLinkDecision';

type MessageKind = 'dm' | 'comment';
type MessageDirection = 'incoming' | 'outgoing' | 'unknown';

export type StoredMessageInput = {
  igAccountId: string;
  threadKey: string;
  platformMessageId: string;
  messageKind: MessageKind;
  direction: MessageDirection;
  senderIgId: string | null;
  recipientIgId: string | null;
  messageText: string | null;
  sentAt: string;
  rawPayload: unknown;
  participantIgId: string | null;
};

export type ThreadState = {
  incomingMessageCount: number;
  outgoingMessageCount: number;
  lastPromoAt: string | null;
};

type ConnectionRecord = {
  igAccountId: string;
  userId: string | null;
  status: string;
  accessToken: string | null;
  tokenExpiresAt: Date | null;
};

type DmOrchestrationInput = {
  inboundMessage: StoredMessageInput;
  threadState: ThreadState;
};

type GraphApiErrorPayload = {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  is_transient?: boolean;
};

type GraphApiResponsePayload = {
  message_id?: string;
  error?: GraphApiErrorPayload;
};

class GraphApiRequestError extends Error {
  statusCode: number;
  errorCode?: number;
  errorType?: string;
  isRetryable: boolean;
  retryCount: number;

  constructor(input: {
    message: string;
    statusCode: number;
    errorCode?: number;
    errorType?: string;
    isRetryable: boolean;
    retryCount: number;
  }) {
    super(input.message);
    this.name = 'GraphApiRequestError';
    this.statusCode = input.statusCode;
    this.errorCode = input.errorCode;
    this.errorType = input.errorType;
    this.isRetryable = input.isRetryable;
    this.retryCount = input.retryCount;
  }
}

const GRAPH_API_VERSION = 'v23.0';
const SEND_TIMEOUT_MS = 30_000;
/** Socket errors raised before the request could reach Meta: definitely not delivered. */
const PRE_CONNECT_ERROR_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
const DM_PIPELINE_DEBUG = process.env.DM_PIPELINE_DEBUG !== '0';

function logDmDebug(event: string, details: Record<string, unknown>) {
  if (!DM_PIPELINE_DEBUG) return;
  console.log(`[dmPipeline] ${event}`, details);
}

export async function getConnectionByAccountId(igAccountId: string): Promise<ConnectionRecord | null> {
  const rows = await db
    .select({
      igAccountId: instagramConnections.igAccountId,
      userId: instagramConnections.userId,
      status: instagramConnections.status,
      accessToken: instagramConnections.accessToken,
      tokenExpiresAt: instagramConnections.tokenExpiresAt,
    })
    .from(instagramConnections)
    .where(eq(instagramConnections.igAccountId, igAccountId))
    .limit(1);

  return rows[0] ?? null;
}

async function getRecentThreadMessages(
  igAccountId: string,
  threadKey: string,
  excludeMessageId: string
): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
  const rows = await db
    .select({
      platformMessageId: instagramMessages.platformMessageId,
      direction: instagramMessages.direction,
      messageText: instagramMessages.messageText,
    })
    .from(instagramMessages)
    .where(and(eq(instagramMessages.igAccountId, igAccountId), eq(instagramMessages.threadKey, threadKey)))
    .orderBy(desc(instagramMessages.sentAt))
    .limit(20);

  return rows
    .filter(
      (row) =>
        row.platformMessageId !== excludeMessageId &&
        typeof row.messageText === 'string' &&
        row.messageText.trim().length > 0 &&
        (row.direction === 'incoming' || row.direction === 'outgoing')
    )
    .reverse()
    .map((row) => ({
      role: row.direction === 'incoming' ? 'user' : 'assistant',
      content: row.messageText as string,
    }));
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function classifyGraphError(status: number, payload: GraphApiResponsePayload): {
  message: string;
  code?: number;
  type?: string;
  retryable: boolean;
} {
  const error = payload.error;
  const message = error?.message || `Graph request failed with status ${status}`;
  const code = error?.code;
  const type = error?.type;
  const retryable =
    Boolean(error?.is_transient) ||
    status === 429 ||
    status >= 500 ||
    code === 2 ||
    code === 4 ||
    code === 17 ||
    code === 341;

  return { message, code, type, retryable };
}

async function insertDeliveryAudit(input: {
  igAccountId: string;
  threadKey: string;
  direction: 'incoming' | 'outgoing';
  status: 'succeeded' | 'failed';
  providerMessageId?: string | null;
  errorCode?: number;
  errorType?: string;
  errorMessage?: string;
  retryCount?: number;
  metadata?: Record<string, unknown>;
}) {
  await db.insert(instagramDeliveryAudit).values({
    igAccountId: input.igAccountId,
    threadKey: input.threadKey,
    direction: input.direction,
    status: input.status,
    providerMessageId: input.providerMessageId || null,
    errorCode: input.errorCode ?? null,
    errorType: input.errorType ?? null,
    errorMessage: input.errorMessage ?? null,
    retryCount: input.retryCount ?? 0,
    metadata: input.metadata ?? null,
  });
}

async function sendInstagramDm(
  igAccountId: string,
  threadKey: string,
  recipientIgId: string,
  text: string,
  accessToken: string,
  sourceMessageId: string
): Promise<{ platformMessageId: string }> {
  const endpoint = `https://graph.instagram.com/${GRAPH_API_VERSION}/${igAccountId}/messages`;
  let lastError: GraphApiRequestError | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(`${endpoint}?access_token=${encodeURIComponent(accessToken)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipient: { id: recipientIgId },
        messaging_type: 'RESPONSE',
        message: { text },
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });

    const payload = (await response.json().catch(() => ({}))) as GraphApiResponsePayload;

    if (response.ok && payload.message_id) {
      await insertDeliveryAudit({
        igAccountId,
        threadKey,
        direction: 'outgoing',
        status: 'succeeded',
        providerMessageId: payload.message_id,
        retryCount: attempt,
        metadata: { recipientIgId, sourceMessageId },
      });
      return { platformMessageId: payload.message_id };
    }

    const classified = classifyGraphError(response.status, payload);
    lastError = new GraphApiRequestError({
      message: classified.message,
      statusCode: response.status,
      errorCode: classified.code,
      errorType: classified.type,
      isRetryable: classified.retryable,
      retryCount: attempt,
    });

    if (classified.retryable && attempt < 1) {
      await wait(500 * (attempt + 1));
      continue;
    }
    break;
  }

  if (lastError) {
    await insertDeliveryAudit({
      igAccountId,
      threadKey,
      direction: 'outgoing',
      status: 'failed',
      errorCode: lastError.errorCode,
      errorType: lastError.errorType,
      errorMessage: lastError.message,
      retryCount: lastError.retryCount,
      metadata: {
        statusCode: lastError.statusCode,
        isRetryable: lastError.isRetryable,
        sourceMessageId,
      },
    });
    throw lastError;
  }

  throw new GraphApiRequestError({
    message: 'Graph API failed',
    statusCode: 500,
    isRetryable: false,
    retryCount: 0,
  });
}

async function setThreadPromoState(igAccountId: string, threadKey: string, platformMessageId: string) {
  await db
    .update(instagramThreads)
    .set({
      lastPromoAt: new Date(),
      lastPromoMessageId: platformMessageId,
      updatedAt: new Date(),
    })
    .where(and(eq(instagramThreads.igAccountId, igAccountId), eq(instagramThreads.threadKey, threadKey)));
}

async function insertPromoAudit(input: {
  igAccountId: string;
  threadKey: string;
  platformMessageId?: string | null;
  personaId?: string | null;
  decision: 'promo_sent' | 'promo_skipped';
  reason: string;
  selectedLinkUrl?: string | null;
  selectedActionType?: string | null;
  selectedSendingBehavior?: string | null;
  metadata?: Record<string, unknown>;
}) {
  await db.insert(instagramPromoAudit).values({
    igAccountId: input.igAccountId,
    threadKey: input.threadKey,
    platformMessageId: input.platformMessageId || null,
    personaId: input.personaId || null,
    decision: input.decision,
    reason: input.reason,
    selectedLinkUrl: input.selectedLinkUrl || null,
    selectedActionType: input.selectedActionType || null,
    selectedSendingBehavior: input.selectedSendingBehavior || null,
    metadata: input.metadata || null,
  });
}

export async function loadThreadState(igAccountId: string, threadKey: string): Promise<ThreadState> {
  const data = await db
    .select({
      incomingMessageCount: instagramThreads.incomingMessageCount,
      outgoingMessageCount: instagramThreads.outgoingMessageCount,
      lastPromoAt: instagramThreads.lastPromoAt,
    })
    .from(instagramThreads)
    .where(and(eq(instagramThreads.igAccountId, igAccountId), eq(instagramThreads.threadKey, threadKey)))
    .limit(1);

  const row = data[0];

  return {
    incomingMessageCount: Number(row?.incomingMessageCount || 0),
    outgoingMessageCount: Number(row?.outgoingMessageCount || 0),
    lastPromoAt: row?.lastPromoAt ? row.lastPromoAt.toISOString() : null,
  };
}

/**
 * Persists one message and updates its thread counters atomically (review #15).
 *
 * One transaction: the thread row is ensured first (the live database enforces the
 * message→thread foreign key per statement), then the message insert, which is ON CONFLICT
 * DO NOTHING on the unique platform id, then the counter upsert. Only a newly inserted
 * message increments the thread counters — with SQL increments,
 * so concurrent arrivals cannot lose updates and duplicates change nothing. Promo state is
 * never written here (only setThreadPromoState writes it), so no stale value is re-written.
 */
export async function recordInstagramMessage(
  message: StoredMessageInput
): Promise<{
  inserted: boolean;
  threadState: ThreadState;
  reason: 'inserted' | 'duplicate' | 'error';
  errorMessage?: string;
}> {
  const isIncoming = message.direction === 'incoming';
  const sentAtDate = new Date(message.sentAt);

  let result: { inserted: true; threadState: ThreadState } | { inserted: false };
  try {
    result = await db.transaction(async (tx) => {
      // The live database enforces instagram_messages (ig_account_id, thread_key) →
      // instagram_threads, checked per statement: the thread row must exist first. Counters are
      // still written only by the upsert below, and only for a newly inserted message.
      await tx
        .insert(instagramThreads)
        .values({
          igAccountId: message.igAccountId,
          threadKey: message.threadKey,
          participantIgId: message.participantIgId,
          updatedAt: new Date(),
        })
        .onConflictDoNothing({ target: [instagramThreads.igAccountId, instagramThreads.threadKey] });
      const insertedRows = await tx
        .insert(instagramMessages)
        .values({
          igAccountId: message.igAccountId,
          threadKey: message.threadKey,
          platformMessageId: message.platformMessageId,
          messageKind: message.messageKind,
          direction: message.direction,
          senderIgId: message.senderIgId,
          recipientIgId: message.recipientIgId,
          messageText: message.messageText,
          sentAt: sentAtDate,
          rawPayload: message.rawPayload,
        })
        .onConflictDoNothing({ target: instagramMessages.platformMessageId })
        .returning({ id: instagramMessages.id });
      if (insertedRows.length === 0) return { inserted: false as const };

      const [thread] = await tx
        .insert(instagramThreads)
        .values({
          igAccountId: message.igAccountId,
          threadKey: message.threadKey,
          participantIgId: message.participantIgId,
          incomingMessageCount: isIncoming ? 1 : 0,
          outgoingMessageCount: isIncoming ? 0 : 1,
          lastIncomingAt: isIncoming ? sentAtDate : null,
          lastOutgoingAt: isIncoming ? null : sentAtDate,
          lastMessageAt: sentAtDate,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [instagramThreads.igAccountId, instagramThreads.threadKey],
          set: {
            participantIgId: sql`coalesce(excluded.participant_ig_id, ${instagramThreads.participantIgId})`,
            incomingMessageCount: sql`${instagramThreads.incomingMessageCount} + ${isIncoming ? 1 : 0}`,
            outgoingMessageCount: sql`${instagramThreads.outgoingMessageCount} + ${isIncoming ? 0 : 1}`,
            lastIncomingAt: sql`greatest(${instagramThreads.lastIncomingAt}, excluded.last_incoming_at)`,
            lastOutgoingAt: sql`greatest(${instagramThreads.lastOutgoingAt}, excluded.last_outgoing_at)`,
            lastMessageAt: sql`greatest(${instagramThreads.lastMessageAt}, excluded.last_message_at)`,
            updatedAt: new Date(),
          },
        })
        .returning({
          incomingMessageCount: instagramThreads.incomingMessageCount,
          outgoingMessageCount: instagramThreads.outgoingMessageCount,
          lastPromoAt: instagramThreads.lastPromoAt,
        });

      return {
        inserted: true as const,
        threadState: {
          incomingMessageCount: Number(thread?.incomingMessageCount ?? 0),
          outgoingMessageCount: Number(thread?.outgoingMessageCount ?? 0),
          lastPromoAt: thread?.lastPromoAt ? thread.lastPromoAt.toISOString() : null,
        },
      };
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('[dmPipeline] Failed to record instagram message', {
      igAccountId: message.igAccountId,
      threadKey: message.threadKey,
      platformMessageId: message.platformMessageId,
      direction: message.direction,
      error: errorMessage,
    });
    return {
      inserted: false,
      threadState: await loadThreadState(message.igAccountId, message.threadKey).catch(() => ({
        incomingMessageCount: 0,
        outgoingMessageCount: 0,
        lastPromoAt: null,
      })),
      reason: 'error',
      errorMessage,
    };
  }

  if (!result.inserted) {
    logDmDebug('duplicate_message', {
      igAccountId: message.igAccountId,
      threadKey: message.threadKey,
      platformMessageId: message.platformMessageId,
    });
    return {
      inserted: false,
      threadState: await loadThreadState(message.igAccountId, message.threadKey),
      reason: 'duplicate',
    };
  }

  try {
    await db
      .update(instagramConnections)
      .set({ webhookVerified: true, updatedAt: new Date() })
      .where(eq(instagramConnections.igAccountId, message.igAccountId));
  } catch (error) {
    console.error('[dmPipeline] Failed to mark webhook_verified on instagram_connections', {
      igAccountId: message.igAccountId,
      platformMessageId: message.platformMessageId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  logDmDebug('message_recorded', {
    igAccountId: message.igAccountId,
    threadKey: message.threadKey,
    platformMessageId: message.platformMessageId,
    direction: message.direction,
    messageKind: message.messageKind,
    ...result.threadState,
  });

  return { inserted: true, threadState: result.threadState, reason: 'inserted' };
}

/**
 * Returns the delay bounds (in minutes) from the active persona's DM settings for the given igAccountId.
 * Used by the process-pending consumer to enforce delay-of-response before processing.
 */
export async function getDelayBoundsForIgAccount(
  igAccountId: string
): Promise<{ delayMin: number; delayMax: number }> {
  const connection = await getConnectionByAccountId(igAccountId);
  if (!connection?.userId) {
    return { delayMin: 0, delayMax: 0 };
  }

  const persona = await getActivePersonaForUser(connection.userId);
  return getDelayBoundsFromPersona(persona);
}

export async function processIncomingDm(input: DmOrchestrationInput): Promise<void> {
  const { inboundMessage, threadState } = input;
  if (!inboundMessage.messageText || !inboundMessage.senderIgId) {
    return;
  }

  const connection = await getConnectionByAccountId(inboundMessage.igAccountId);
  const accessToken = connection?.accessToken;
  if (!connection?.userId || !accessToken || !isInstagramConnectionUsable(connection, new Date())) {
    await insertPromoAudit({
      igAccountId: inboundMessage.igAccountId,
      threadKey: inboundMessage.threadKey,
      platformMessageId: inboundMessage.platformMessageId,
      decision: 'promo_skipped',
      reason: 'missing_connection_or_token',
    });
    return;
  }

  const persona = await getActivePersonaForUser(connection.userId);
  if (!persona) {
    await insertPromoAudit({
      igAccountId: inboundMessage.igAccountId,
      threadKey: inboundMessage.threadKey,
      platformMessageId: inboundMessage.platformMessageId,
      decision: 'promo_skipped',
      reason: 'missing_persona',
    });
    return;
  }

  const decision = decideProductLink({
    links: persona.productLinks,
    incomingMessageCount: threadState.incomingMessageCount,
    lastPromoAt: threadState.lastPromoAt,
    latestUserMessage: inboundMessage.messageText,
    now: new Date(),
  });

  const promoInstruction = decision.shouldSendPromo
    ? `Include exactly one short and natural recommendation with this URL: ${decision.selectedLink.url}. Action type: ${
        decision.selectedLink.actionType || 'buy'
      }.`
    : 'Do not include product links unless explicitly asked in the current message.';

  const history = await getRecentThreadMessages(
    inboundMessage.igAccountId,
    inboundMessage.threadKey,
    inboundMessage.platformMessageId
  );

  const subscriptionPlan = normalizePlan(await getUserPlan(connection.userId));
  const maxReplyChars = getPersonaReplyMaxChars(subscriptionPlan);
  const activeSkills = resolveActiveSkills(persona.skills, subscriptionPlan);

  const userId = connection.userId;
  type PromoState = {
    shouldSendPromo: boolean;
    reason: string;
    personaId: string;
    selectedLinkUrl: string | null;
    selectedActionType: string | null;
    selectedSendingBehavior: string | null;
  };

  // Review #11: reply text is staged durably before debit/send; see lib/outbound/outboundReplies.
  await deliverOutboundReply({
    platform: 'instagram',
    sourceMessageId: inboundMessage.platformMessageId,
    canSend: (row) => isDmAutorespondEnabled(row.userId),

    stage: async () => {
      if (!(await isDmAutorespondEnabled(userId))) {
        await insertPromoAudit({
          igAccountId: inboundMessage.igAccountId,
          threadKey: inboundMessage.threadKey,
          platformMessageId: inboundMessage.platformMessageId,
          personaId: persona.id,
          decision: 'promo_skipped',
          reason: 'autorespond_disabled',
        });
        return null;
      }

      const affordability = await canAffordEstimatedMessage(userId);
      if (!affordability.allowed) {
        await insertPromoAudit({
          igAccountId: inboundMessage.igAccountId,
          threadKey: inboundMessage.threadKey,
          platformMessageId: inboundMessage.platformMessageId,
          personaId: persona.id,
          decision: 'promo_skipped',
          reason: 'insufficient_credits',
          metadata: {
            requiredCredits: affordability.requiredCredits,
            remainingCredits: affordability.remainingCredits,
            estimatedCredits: creditsFromCostMicros(estimateMessageCostMicros()),
          },
        });
        return null;
      }

      const aiReply = await generateAiReply(
        buildSystemPrompt(persona, promoInstruction, 'instagram', activeSkills),
        history,
        inboundMessage.messageText as string,
        { maxReplyChars }
      );

      const promo: PromoState = {
        shouldSendPromo: decision.shouldSendPromo,
        reason: decision.reason,
        personaId: persona.id,
        selectedLinkUrl: decision.shouldSendPromo ? decision.selectedLink.url : null,
        selectedActionType: decision.shouldSendPromo ? decision.selectedLink.actionType || null : null,
        selectedSendingBehavior: decision.shouldSendPromo ? decision.selectedLink.sendingBehavior || null : null,
      };

      return {
        userId,
        accountId: inboundMessage.igAccountId,
        threadKey: inboundMessage.threadKey,
        recipientId: inboundMessage.senderIgId as string,
        replyText: aiReply.replyText,
        debitKey: inboundMessage.platformMessageId,
        usage: {
          model: aiReply.model,
          promptTokens: aiReply.promptTokens,
          completionTokens: aiReply.completionTokens,
          totalTokens: aiReply.totalTokens,
          apiCostMicros: aiReply.apiCostMicros,
        },
        promo,
        debitMetadata: { source: 'processIncomingDm' },
      };
    },

    send: async (row) => {
      try {
        const sent = await sendInstagramDm(
          row.accountId,
          row.threadKey,
          row.recipientId,
          row.replyText,
          accessToken,
          row.sourceMessageId
        );
        return { kind: 'sent', providerMessageId: sent.platformMessageId };
      } catch (error) {
        if (error instanceof GraphApiRequestError) {
          return { kind: 'rejected', error: error.message, retryable: error.isRetryable };
        }
        const code = (error as { cause?: { code?: string } })?.cause?.code;
        const message = error instanceof Error ? error.message : String(error);
        if (code && PRE_CONNECT_ERROR_CODES.has(code)) {
          return { kind: 'rejected', error: `${message} (${code})`, retryable: true };
        }
        return { kind: 'unknown', error: message };
      }
    },

    // The delivery audit row is written right after Meta accepts the message, keyed by source id.
    reconcile: async (row) => {
      const audits = await db
        .select({ status: instagramDeliveryAudit.status, providerMessageId: instagramDeliveryAudit.providerMessageId })
        .from(instagramDeliveryAudit)
        .where(
          and(
            eq(instagramDeliveryAudit.igAccountId, row.accountId),
            eq(instagramDeliveryAudit.direction, 'outgoing'),
            sql`${instagramDeliveryAudit.metadata}->>'sourceMessageId' = ${row.sourceMessageId}`,
            gt(instagramDeliveryAudit.createdAt, row.createdAt)
          )
        );
      const ok = audits.find((a) => a.status === 'succeeded' && a.providerMessageId);
      if (ok?.providerMessageId) return { kind: 'sent', providerMessageId: ok.providerMessageId };
      // Graph API offers no lookup by our key; without a success audit the outcome is unknown.
      return { kind: 'unknown' };
    },

    onSent: async (row) => {
      const promo = row.promo as PromoState | null;
      const recorded = await recordInstagramMessage({
        igAccountId: row.accountId,
        threadKey: row.threadKey,
        platformMessageId: row.providerMessageId as string,
        messageKind: 'dm',
        direction: 'outgoing',
        senderIgId: row.accountId,
        recipientIgId: row.recipientId,
        messageText: row.replyText,
        sentAt: (row.sentAt ?? new Date()).toISOString(),
        rawPayload: {
          sourceMessageId: row.sourceMessageId,
          providerResponse: { platformMessageId: row.providerMessageId },
          outboundReplyId: row.id,
        },
        participantIgId: row.recipientId,
      });
      if (recorded.reason === 'error') throw new Error(`recording sent reply failed: ${recorded.errorMessage}`);
      if (!recorded.inserted) return; // already recorded by an earlier attempt

      if (promo?.shouldSendPromo) {
        await setThreadPromoState(row.accountId, row.threadKey, row.providerMessageId as string);
      }
      await insertPromoAudit({
        igAccountId: row.accountId,
        threadKey: row.threadKey,
        platformMessageId: row.providerMessageId,
        personaId: promo?.personaId ?? null,
        decision: promo?.shouldSendPromo ? 'promo_sent' : 'promo_skipped',
        reason: promo?.reason ?? 'unknown',
        selectedLinkUrl: promo?.selectedLinkUrl ?? null,
        selectedActionType: promo?.selectedActionType ?? null,
        selectedSendingBehavior: promo?.selectedSendingBehavior ?? null,
        metadata: {
          incomingMessageCount: threadState.incomingMessageCount,
          outgoingMessageCount: threadState.outgoingMessageCount,
        },
      });
    },
  });
}
