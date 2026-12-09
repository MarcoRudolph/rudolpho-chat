import { eq } from 'drizzle-orm';
import { db } from '@/drizzle';
import { userAutorespondSettings } from '@/drizzle/schema/autorespond';

export type AutorespondSettings = {
  dmAutorespond: boolean;
  /** Comment replies are not implemented yet; always false and not settable. */
  commentAutorespond: false;
};

const DEFAULTS: AutorespondSettings = { dmAutorespond: true, commentAutorespond: false };

export async function getAutorespondSettings(userId: string): Promise<AutorespondSettings> {
  const [row] = await db
    .select({ dmAutorespond: userAutorespondSettings.dmAutorespond })
    .from(userAutorespondSettings)
    .where(eq(userAutorespondSettings.userId, userId))
    .limit(1);
  return row ? { dmAutorespond: row.dmAutorespond, commentAutorespond: false } : DEFAULTS;
}

export async function setDmAutorespond(userId: string, enabled: boolean): Promise<AutorespondSettings> {
  await db
    .insert(userAutorespondSettings)
    .values({ userId, dmAutorespond: enabled, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: userAutorespondSettings.userId,
      set: { dmAutorespond: enabled, updatedAt: new Date() },
    });
  return { dmAutorespond: enabled, commentAutorespond: false };
}

/** Checked before generation and again before charging/sending a staged DM reply. */
export async function isDmAutorespondEnabled(userId: string): Promise<boolean> {
  return (await getAutorespondSettings(userId)).dmAutorespond;
}
