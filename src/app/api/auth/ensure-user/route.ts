import { NextRequest, NextResponse } from 'next/server';
import { requireAuthenticatedUser } from '@/lib/security/requestAuth';
import { ensurePublicUserFromAuth } from '@/lib/users/ensurePublicUser';

export const runtime = 'nodejs';

/**
 * POST /api/auth/ensure-user — after an email/password sign-in (review #16), make sure the
 * Supabase Auth user has its public.users row (same as the OAuth callback does).
 * The user id comes from the verified session only, never from the request body.
 */
export async function POST(request: NextRequest) {
  const auth = await requireAuthenticatedUser(request);
  if (auth.response) return auth.response;
  try {
    await ensurePublicUserFromAuth({ userId: auth.userId });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('[ensure-user] failed', error);
    return NextResponse.json({ error: 'Failed to prepare account' }, { status: 500 });
  }
}
