import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/drizzle';
import { instagramConnections } from '@/drizzle/schema/instagram';
import { isInstagramConnectionUsable } from '@/lib/instagram/connectionStatus';
import { requireAuthenticatedUser, validateRequestedUserId } from '@/lib/security/requestAuth';
import { describeDbError } from '@/lib/db/describeDbError';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const auth = await requireAuthenticatedUser(request);
  if (auth.response) return auth.response;
  const mismatch = validateRequestedUserId(request.nextUrl.searchParams.get('userId'), auth.userId);
  if (mismatch) return mismatch;

  const startedAt = Date.now();
  let rows: Array<{
    igAccountId: string;
    igUsername: string | null;
    status: string;
    accessToken: string | null;
    tokenExpiresAt: Date | null;
  }>;
  try {
    rows = await db
      .select({
        igAccountId: instagramConnections.igAccountId,
        igUsername: instagramConnections.igUsername,
        status: instagramConnections.status,
        accessToken: instagramConnections.accessToken,
        tokenExpiresAt: instagramConnections.tokenExpiresAt,
      })
      .from(instagramConnections)
      .where(eq(instagramConnections.userId, auth.userId));
  } catch (error) {
    console.error('[instagram-status]', {
      stage: 'query_failed',
      elapsedMs: Date.now() - startedAt,
      errors: describeDbError(error),
    });
    throw error;
  }

  const now = new Date();
  const usable = rows.find((row) => isInstagramConnectionUsable(row, now));
  console.log('[instagram-status]', {
    stage: 'checked',
    connected: Boolean(usable),
    elapsedMs: Date.now() - startedAt,
  });
  if (!usable) {
    return NextResponse.json({ connected: false });
  }

  return NextResponse.json({
    connected: true,
    igAccountId: usable.igAccountId,
    igUsername: usable.igUsername,
  });
}
