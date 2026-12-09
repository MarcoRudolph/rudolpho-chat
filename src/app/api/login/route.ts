import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

/**
 * Retired (review #16): this endpoint checked/created a password in public.users but never
 * issued the Supabase session that the dashboard and protected routes require. Email auth
 * now uses Supabase Auth directly from the client (supabase.auth.signInWithPassword).
 */
export async function POST() {
  return NextResponse.json(
    { code: 'ENDPOINT_RETIRED', message: 'Use Supabase Auth email sign-in/sign-up.' },
    { status: 410 }
  );
}
