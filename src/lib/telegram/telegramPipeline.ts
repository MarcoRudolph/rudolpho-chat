import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '@/drizzle';
import {
  telegramChatLinks,
  telegramMessages,
  telegramThreads,
  telegramUserSessions,
} from '@/drizzle/schema/telegram';
import { getPersonaReplyMaxChars, normalizePlan } from '@/lib/billing/plans';
import { canAffordEstimatedMessage } from '@/lib/billing/service';
import { deliverOutboundReply } from '@/lib/outbound/outboundReplies';
import { isDmAutorespondEnabled } from '@/lib/autorespond/settings';
import { decideProductLink } from '@/lib/instagram/productLinkDecision';
import {
  buildSystemPrompt,
  generateAiReply,
  getActivePersonaForUser,
  getDelayBoundsFromPersona,
} from '@/lib/persona/personaAi';
import { resolveActiveSkills } from '@/lib/persona/personaSkills';
import { getUserPlan } from '@/lib/subscription';
import { gramjsFindOutgoingMessage, gramjsSendMessageAsUser, newTelegramRandomId } from './gramjsUserClient';
import { classifyTelegramSendError } from './sendMessageResult';
import { decryptSessionString } from './sessionCrypto';

export type TelegramThreadState = {
  incomingMessageCount: number;
  outgoingMessageCount: number;
  lastPromoAt: string | null;
};

export type TelegramStoredMessageInput = {
  userId: string;
  threadKey: string;
  platformMessageId: string;
  messageKind: 'dm' | 'channel_post' | 'group';
  direction: 'incoming' | 'outgoing' | 'unknown';
  senderTelegramUserId: string | null;
  recipientTelegramUserId: string | null;
  chatId: string;
  messageText: string | null;
  sentAt: string;
  rawPayload: unknown;
  participantTelegramUserId: string | null;
  telegramMessageId?: number;
};

export type TelegramOrchestrationInput = {
  inboundMessage: TelegramStoredMessageInput;
  threadState: TelegramThreadState;
  updateKind: 'dm_private' | 'channel_post' | 'group_message';
};

export async function getTelegramSessionStringForUser(userId: string): Promise<string | null> {
  const rows = await db
    .select({ enc: telegramUserSessions.encryptedSession })
    .from(telegramUserSessions)
    .where(
      and(eq(telegramUserSessions.userId, userId), eq(telegramUserSessions.status, 'connected'))
    )
    .limit(1);
  const enc = rows[0]?.enc;
  if (!enc) return null;
  try {
    return decryptSessionString(enc);
  } catch {
    return null;
  }
}

export async function getTelegramIdentityByTelegramUserId(
  telegramUserId: string
): Promise<{ userId: string } | null> {
  const rows = await db
    .select({ userId: telegramUserSessions.userId })
    .from(telegramUserSessions)
    .where(
      and(
        eq(telegramUserSessions.telegramUserId, telegramUserId),
        eq(telegramUserSessions.status, 'connected')
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function getTelegramOwnerForChat(chatId: string): Promise<{ userId: string } | null> {
  const rows = await db
    .select({ userId: telegramChatLinks.userId })
    .from(telegramChatLinks)
    .where(and(eq(telegramChatLinks.telegramChatId, chatId), eq(telegramChatLinks.enabled, true)))
    .limit(1);
  return rows[0] ?? null;
}

export async function loadTelegramThreadState(userId: string, threadKey: string): Promise<TelegramThreadState> {
  const data = await db
    .select({
      incomingMessageCount: telegramThreads.incomingMessageCount,
      outgoingMessageCount: telegramThreads.outgoingMessageCount,
      lastPromoAt: telegramThreads.lastPromoAt,
    })
    .from(telegramThreads)
    .where(and(eq(telegramThreads.userId, userId), eq(telegramThreads.threadKey, threadKey)))
    .limit(1);

  const row = data[0];
  return {
    incomingMessageCount: Number(row?.incomingMessageCount || 0),
    outgoingMessageCount: Number(row?.outgoingMessageCount || 0),
    lastPromoAt: row?.lastPromoAt ? row.lastPromoAt.toISOString() : null,
  };
}

/**
 * Persists one message and updates its thread counters atomically (review #15): only a newly
 * inserted (unique) message increments counters, via SQL increments in the same transaction.
 * Promo state is written only by setTelegramThreadPromoState.
 */
export async function recordTelegramMessage(message: TelegramStoredMessageInput): Promise<{
  inserted: boolean;
  threadState: TelegramThreadState;
  reason: 'inserted' | 'duplicate' | 'error';
  errorMessage?: string;
}> {
  const isIncoming = message.direction === 'incoming';
  const sentAtDate = new Date(message.sentAt);

  try {
    const result = await db.transaction(async (tx) => {
      const insertedRows = await tx
        .insert(telegramMessages)
        .values({
          userId: message.userId,
          threadKey: message.threadKey,
          platformMessageId: message.platformMessageId,
          messageKind: message.messageKind,
          direction: message.direction,
          senderTelegramUserId: message.senderTelegramUserId,
          recipientTelegramUserId: message.recipientTelegramUserId,
          chatId: message.chatId,
          messageText: message.messageText,
          sentAt: sentAtDate,
          rawPayload: message.rawPayload as Record<string, unknown>,
        })
        .onConflictDoNothing({ target: telegramMessages.platformMessageId })
        .returning({ id: telegramMessages.id });
      if (insertedRows.length === 0) return null;

      const [thread] = await tx
        .insert(telegramThreads)
        .values({
          userId: message.userId,
          threadKey: message.threadKey,
          chatKind: message.messageKind,
          participantTelegramUserId: message.participantTelegramUserId,
          incomingMessageCount: isIncoming ? 1 : 0,
          outgoingMessageCount: isIncoming ? 0 : 1,
          lastIncomingAt: isIncoming ? sentAtDate : null,
          lastOutgoingAt: isIncoming ? null : sentAtDate,
          lastMessageAt: sentAtDate,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [telegramThreads.userId, telegramThreads.threadKey],
          set: {
            chatKind: message.messageKind,
            participantTelegramUserId: sql`coalesce(excluded.participant_telegram_user_id, ${telegramThreads.participantTelegramUserId})`,
            incomingMessageCount: sql`${telegramThreads.incomingMessageCount} + ${isIncoming ? 1 : 0}`,
            outgoingMessageCount: sql`${telegramThreads.outgoingMessageCount} + ${isIncoming ? 0 : 1}`,
            lastIncomingAt: sql`greatest(${telegramThreads.lastIncomingAt}, excluded.last_incoming_at)`,
            lastOutgoingAt: sql`greatest(${telegramThreads.lastOutgoingAt}, excluded.last_outgoing_at)`,
            lastMessageAt: sql`greatest(${telegramThreads.lastMessageAt}, excluded.last_message_at)`,
            updatedAt: new Date(),
          },
        })
        .returning({
          incomingMessageCount: telegramThreads.incomingMessageCount,
          outgoingMessageCount: telegramThreads.outgoingMessageCount,
          lastPromoAt: telegramThreads.lastPromoAt,
        });

      return {
        incomingMessageCount: Number(thread?.incomingMessageCount ?? 0),
        outgoingMessageCount: Number(thread?.outgoingMessageCount ?? 0),
        lastPromoAt: thread?.lastPromoAt ? thread.lastPromoAt.toISOString() : null,
      };
    });

    if (!result) {
      return {
        inserted: false,
        threadState: await loadTelegramThreadState(message.userId, message.threadKey),
        reason: 'duplicate',
      };
    }
    return { inserted: true, threadState: result, reason: 'inserted' };
  } catch (error) {
    return {
      inserted: false,
      threadState: await loadTelegramThreadState(message.userId, message.threadKey).catch(() => ({
        incomingMessageCount: 0,
        outgoingMessageCount: 0,
        lastPromoAt: null,
      })),
      reason: 'error',
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
}

async function getRecentTelegramThreadMessages(
  userId: string,
  threadKey: string,
  excludePlatformMessageId: string
): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
  const rows = await db
    .select({
      platformMessageId: telegramMessages.platformMessageId,
      direction: telegramMessages.direction,
      messageText: telegramMessages.messageText,
    })
    .from(telegramMessages)
    .where(and(eq(telegramMessages.userId, userId), eq(telegramMessages.threadKey, threadKey)))
    .orderBy(desc(telegramMessages.sentAt))
    .limit(20);

  return rows
    .filter(
      (row) =>
        row.platformMessageId !== excludePlatformMessageId &&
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

async function setTelegramThreadPromoState(userId: string, threadKey: string, platformMessageId: string) {
  await db
    .update(telegramThreads)
    .set({
      lastPromoAt: new Date(),
      lastPromoMessageId: platformMessageId,
      updatedAt: new Date(),
    })
    .where(and(eq(telegramThreads.userId, userId), eq(telegramThreads.threadKey, threadKey)));
}

export async function getDelayBoundsForTelegramUser(userId: string): Promise<{
  delayMin: number;
  delayMax: number;
}> {
  const persona = await getActivePersonaForUser(userId);
  return getDelayBoundsFromPersona(persona);
}

export async function processIncomingTelegram(input: TelegramOrchestrationInput): Promise<void> {
  const { inboundMessage, threadState, updateKind } = input;
  if (!inboundMessage.messageText || inboundMessage.direction !== 'incoming') {
    return;
  }

  const persona = await getActivePersonaForUser(inboundMessage.userId);
  if (!persona) {
    return;
  }

  const useProductLinkRules = updateKind === 'dm_private';
  const productDecision = useProductLinkRules
    ? decideProductLink({
        links: persona.productLinks,
        incomingMessageCount: threadState.incomingMessageCount,
        lastPromoAt: threadState.lastPromoAt,
        latestUserMessage: inboundMessage.messageText,
        now: new Date(),
      })
    : null;

  const promoInstruction =
    useProductLinkRules && productDecision
      ? productDecision.shouldSendPromo
        ? `Include exactly one short and natural recommendation with this URL: ${productDecision.selectedLink.url}. Action type: ${
            productDecision.selectedLink.actionType || 'buy'
          }.`
        : 'Do not include product links unless explicitly asked in the current message.'
      : 'Do not include product links unless explicitly asked in the current message.';

  const history = await getRecentTelegramThreadMessages(
    inboundMessage.userId,
    inboundMessage.threadKey,
    inboundMessage.platformMessageId
  );

  const subscriptionPlan = normalizePlan(await getUserPlan(inboundMessage.userId));
  const maxReplyChars = getPersonaReplyMaxChars(subscriptionPlan);
  const activeSkills = resolveActiveSkills(persona.skills, subscriptionPlan);

  const userId = inboundMessage.userId;
  type PromoState = { shouldSendPromo: boolean };

  // Review #11: stage → debit → send with reconcile; see lib/outbound/outboundReplies.
  await deliverOutboundReply({
    platform: 'telegram',
    sourceMessageId: inboundMessage.platformMessageId,
    // Fixed random_id per reply: Telegram rejects a second send of the same reply.
    newProviderRandomId: newTelegramRandomId,
    canSend: async (row) => updateKind !== 'dm_private' || isDmAutorespondEnabled(row.userId),

    stage: async () => {
      if (updateKind === 'dm_private' && !(await isDmAutorespondEnabled(userId))) return null;

      // Check the session BEFORE generating/debiting: no session means nothing can be sent.
      if (!(await getTelegramSessionStringForUser(userId))) return null;

      const affordability = await canAffordEstimatedMessage(userId);
      if (!affordability.allowed) return null;

      const aiReply = await generateAiReply(
        buildSystemPrompt(persona, promoInstruction, 'telegram', activeSkills),
        history,
        inboundMessage.messageText as string,
        { maxReplyChars }
      );

      return {
        userId,
        accountId: 'telegram',
        threadKey: inboundMessage.threadKey,
        recipientId: inboundMessage.chatId,
        replyToProviderId: inboundMessage.telegramMessageId != null ? String(inboundMessage.telegramMessageId) : null,
        replyText: aiReply.replyText,
        debitKey: `tg-ai-${inboundMessage.platformMessageId}`,
        usage: {
          model: aiReply.model,
          promptTokens: aiReply.promptTokens,
          completionTokens: aiReply.completionTokens,
          totalTokens: aiReply.totalTokens,
          apiCostMicros: aiReply.apiCostMicros,
        },
        promo: { shouldSendPromo: Boolean(useProductLinkRules && productDecision?.shouldSendPromo) },
        debitMetadata: { source: 'processIncomingTelegram', updateKind },
      };
    },

    send: async (row) => {
      const sessionString = await getTelegramSessionStringForUser(row.userId);
      if (!sessionString) {
        return { kind: 'rejected', error: 'telegram session no longer connected', retryable: false };
      }
      try {
        const sent = await gramjsSendMessageAsUser({
          sessionString,
          peerId: row.recipientId,
          text: row.replyText,
          replyToMsgId: row.replyToProviderId ? Number(row.replyToProviderId) : undefined,
          randomId: row.providerRandomId,
        });
        return { kind: 'sent', providerMessageId: String(sent.messageId) };
      } catch (error) {
        // RANDOM_ID_DUPLICATE → unknown (reconcile finds it); other RPC errors → rejected.
        return classifyTelegramSendError(error);
      }
    },

    reconcile: async (row) => {
      const sessionString = await getTelegramSessionStringForUser(row.userId);
      if (!sessionString) return { kind: 'unknown' };
      try {
        const found = await gramjsFindOutgoingMessage({
          sessionString,
          peerId: row.recipientId,
          text: row.replyText,
          sinceEpochSec: Math.floor(row.createdAt.getTime() / 1000) - 60,
          replyToMsgId: row.replyToProviderId ? Number(row.replyToProviderId) : undefined,
        });
        if (found.kind === 'found') return { kind: 'sent', providerMessageId: String(found.messageId) };
        if (found.kind === 'not_found') return { kind: 'not_sent' };
        // truncated: history since the attempt was not fully checked → manual review, never re-send.
        return { kind: 'unknown' };
      } catch {
        return { kind: 'unknown' };
      }
    },

    onSent: async (row) => {
      const outPlatformId = `out:${row.recipientId}:${row.providerMessageId}`;
      const recorded = await recordTelegramMessage({
        userId: row.userId,
        threadKey: row.threadKey,
        platformMessageId: outPlatformId,
        messageKind: inboundMessage.messageKind,
        direction: 'outgoing',
        senderTelegramUserId: null,
        recipientTelegramUserId: inboundMessage.participantTelegramUserId,
        chatId: row.recipientId,
        messageText: row.replyText,
        sentAt: (row.sentAt ?? new Date()).toISOString(),
        rawPayload: {
          gramjs: { messageId: Number(row.providerMessageId) },
          sourceMessageId: row.sourceMessageId,
          outboundReplyId: row.id,
        },
        participantTelegramUserId: inboundMessage.participantTelegramUserId,
      });
      if (recorded.reason === 'error') throw new Error(`recording sent reply failed: ${recorded.errorMessage}`);
      if (recorded.inserted && (row.promo as PromoState | null)?.shouldSendPromo) {
        await setTelegramThreadPromoState(row.userId, row.threadKey, outPlatformId);
      }
    },
  });
}
