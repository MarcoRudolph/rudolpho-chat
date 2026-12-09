import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/**
 * Durable outbound reply operations (review #11). One row per inbound message per platform:
 * the generated reply is staged here BEFORE the debit and the provider call, so a retry
 * re-sends the same text, debits at most once, and can reconcile an ambiguous send.
 */
export const outboundReplies = pgTable(
  'outbound_replies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    platform: text('platform').notNull(), // instagram | telegram
    sourceMessageId: text('source_message_id').notNull(),
    userId: text('user_id').notNull(),
    accountId: text('account_id').notNull(),
    threadKey: text('thread_key').notNull(),
    recipientId: text('recipient_id').notNull(),
    replyToProviderId: text('reply_to_provider_id'),
    replyText: text('reply_text').notNull(),
    debitKey: text('debit_key').notNull(),
    usage: jsonb('usage').notNull(),
    promo: jsonb('promo'),
    status: text('status').notNull().default('staged'), // staged | sending | sent | failed | uncertain | cancelled
    sendAttempts: integer('send_attempts').notNull().default(0),
    providerMessageId: text('provider_message_id'),
    // Provider idempotency id reused on every send attempt (Telegram random_id; migration 0022).
    providerRandomId: text('provider_random_id'),
    errorMessage: text('error_message'),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sourceUidx: uniqueIndex('outbound_replies_source_uidx').on(table.platform, table.sourceMessageId),
    statusIdx: index('outbound_replies_status_idx').on(table.status, table.updatedAt),
  })
);
