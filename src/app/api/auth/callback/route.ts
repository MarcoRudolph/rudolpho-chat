import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { getSupabaseServerConfig } from '@/lib/supabase/serverConfig';
import { ensurePublicUserFromAuth } from '@/lib/users/ensurePublicUser';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get('code');
  const error = searchParams.get('error');
  const errorDescription = searchParams.get('error_description');

  console.info('[AuthCallback] GET received', {
    hasCode: Boolean(code),
    codeLength: code?.length ?? 0,
    error: error ?? null,
    errorDescription: errorDescription ?? null,
    pathname: new URL(request.url).pathname,
    origin: request.headers.get('origin'),
    host: request.headers.get('host'),
  });

  // Preserve the host that started PKCE (www and apex have separate cookie jars).
  const siteUrl = request.nextUrl.origin;
  console.info('[AuthCallback] siteUrl for redirect', { siteUrl });

  if (error) {
    console.error('[AuthCallback] OAuth error:', error, errorDescription);
    return NextResponse.redirect(
      new URL(`/dashboard?error=${encodeURIComponent(errorDescription || error)}`, siteUrl)
    );
  }

  if (!code) {
    console.error('[AuthCallback] No authorization code received');
    return NextResponse.redirect(
      new URL('/dashboard?error=No authorization code received', siteUrl)
    );
  }

  try {
    const config = getSupabaseServerConfig();
    if (!config) throw new Error('Supabase server configuration missing');
    const redirectUrl = new URL('/dashboard?status=success', siteUrl);
    const response = NextResponse.redirect(redirectUrl);
    const supabase = createServerClient(config.url, config.anonKey, {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (cookies) => {
          cookies.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    });
    console.info('[AuthCallback] Supabase client created, exchanging code for session');

    // Exchange the authorization code for a session
    const { data, error: exchangeError } = await supabase.auth.exchangeCodeForSession(code);

    console.info('[AuthCallback] exchangeCodeForSession result', {
      hasSession: Boolean(data?.session),
      hasUser: Boolean(data?.user),
      userId: data?.user?.id ?? null,
      exchangeError: exchangeError?.message ?? null,
    });

    if (exchangeError) {
      console.error('[AuthCallback] Error exchanging code for session:', exchangeError);
      return NextResponse.redirect(
        new URL(`/dashboard?error=${encodeURIComponent(exchangeError.message)}`, siteUrl)
      );
    }

    if (data.session) {
      // Ensure OAuth user exists in public.users for subscription, get-user-locale, etc.
      const authUser = data.user;
      if (authUser?.id) {
        try {
          await ensurePublicUserFromAuth({
            userId: authUser.id,
            email: authUser.email ?? null,
          });
        } catch (syncErr) {
          console.warn('[AuthCallback] User sync to public.users failed (non-fatal):', syncErr);
        }
      }

      console.info('[AuthCallback] Success, redirecting to', { redirectUrl: redirectUrl.toString() });
      return response;
    }

    console.error('[AuthCallback] No session received after code exchange');
    return NextResponse.redirect(
      new URL('/dashboard?error=Authentication failed', siteUrl)
    );
  } catch (err) {
    console.error('[AuthCallback] Unexpected error', {
      message: err instanceof Error ? err.message : String(err),
      name: err instanceof Error ? err.name : undefined,
      stack: err instanceof Error ? err.stack : undefined,
    });
    return NextResponse.redirect(
      new URL('/dashboard?error=Unexpected error during authentication', siteUrl)
    );
  }
}

