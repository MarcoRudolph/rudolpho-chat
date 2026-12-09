import { boolean, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** Per-user autorespond switch (review #17). No row = defaults (DM autorespond on). */
export const userAutorespondSettings = pgTable('user_autorespond_settings', {
  userId: text('user_id').primaryKey(),
  dmAutorespond: boolean('dm_autorespond').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
