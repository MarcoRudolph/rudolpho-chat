import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAuthenticatedUser } from '@/lib/security/requestAuth';
import { getAutorespondSettings, setDmAutorespond } from '@/lib/autorespond/settings';

export const runtime = 'nodejs';

/** GET/PUT /api/autorespond-settings — the signed-in user's autorespond switches (review #17). */
export async function GET(request: NextRequest) {
  const auth = await requireAuthenticatedUser(request);
  if (auth.response) return auth.response;
  try {
    return NextResponse.json(await getAutorespondSettings(auth.userId));
  } catch (error) {
    console.error('[autorespond-settings] load failed', error);
    return NextResponse.json({ error: 'Failed to load settings' }, { status: 500 });
  }
}

const putSchema = z.object({ dmAutorespond: z.boolean() }).strict();

export async function PUT(request: NextRequest) {
  const auth = await requireAuthenticatedUser(request);
  if (auth.response) return auth.response;

  const parsed = putSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Body must be { "dmAutorespond": boolean }' }, { status: 400 });
  }
  try {
    return NextResponse.json(await setDmAutorespond(auth.userId, parsed.data.dmAutorespond));
  } catch (error) {
    console.error('[autorespond-settings] save failed', error);
    return NextResponse.json({ error: 'Failed to save settings' }, { status: 500 });
  }
}
