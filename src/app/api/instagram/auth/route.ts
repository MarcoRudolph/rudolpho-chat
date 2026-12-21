import { NextRequest, NextResponse } from 'next/server';
import {
  OAUTH_NONCE_COOKIE,
  OAUTH_STATE_TTL_SECONDS,
  generateOAuthNonce,
  resolveOAuthStateSecret,
  signOAuthState,
} from '@/lib/oauth/state';
import { requireAuthenticatedUser, validateRequestedUserId } from '@/lib/security/requestAuth';
import { instagramLinkTraceId, logInstagramLinkStage } from '@/lib/instagram/linkTrace';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const auth = await requireAuthenticatedUser(request);
  if (auth.response) return auth.response;

  const clientId =
    process.env.INSTAGRAM_APP_ID ||
    process.env.NEXT_PUBLIC_INSTAGRAM_CLIENT_ID ||
    process.env.INSTAGRAM_CLIENT_ID ||
    process.env.META_APP_ID ||
    process.env.FACEBOOK_APP_ID;
  const requestOrigin = new URL(request.url).origin;
  const requestedUserId = request.nextUrl.searchParams.get('userId');
  const mismatch = validateRequestedUserId(requestedUserId, auth.userId);
  if (mismatch) return mismatch;

  const stateSecret = resolveOAuthStateSecret();
  if (!clientId || !stateSecret) {
    return NextResponse.json({ error: 'Instagram Login OAuth is not configured' }, { status: 500 });
  }

  const redirectUri = `${requestOrigin}/api/instagram/callback`;
  const scopes = [
    'instagram_business_basic',
    'instagram_business_manage_messages',
    'instagram_business_manage_comments',
    'instagram_business_content_publish',
  ];

  // Primary path: direct Instagram login.
  const url = new URL('https://www.instagram.com/oauth/authorize');
  url.searchParams.append('client_id', clientId);
  url.searchParams.append('redirect_uri', redirectUri);
  url.searchParams.append('response_type', 'code');
  url.searchParams.append('scope', scopes.join(','));
  url.searchParams.append('force_reauth', 'true');
  // Signed, expiring state bound to this browser via an HttpOnly nonce cookie.
  const nonce = generateOAuthNonce();
  const state = await signOAuthState({ flow: 'instagram_login', userId: auth.userId, nonce }, stateSecret);
  url.searchParams.append('state', state);

  const responseMode = request.nextUrl.searchParams.get('mode');
  const response =
    responseMode === 'json'
      ? NextResponse.json({ redirectUrl: url.toString() })
      : NextResponse.redirect(url.toString());

  response.cookies.set(OAUTH_NONCE_COOKIE, nonce, {
    httpOnly: true,
    secure: new URL(request.url).protocol === 'https:',
    sameSite: 'lax',
    path: '/api/instagram/callback',
    maxAge: OAUTH_STATE_TTL_SECONDS,
  });

  logInstagramLinkStage(await instagramLinkTraceId(nonce), 'oauth_started');
  return response;
}
