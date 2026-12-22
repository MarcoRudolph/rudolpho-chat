import { NextRequest, NextResponse } from 'next/server';
import { and, eq, isNull, or } from 'drizzle-orm';
import { db, resolvePostgresUrl } from '@/drizzle';
import { instagramConnections } from '@/drizzle/schema/instagram';
import { OAUTH_NONCE_COOKIE, resolveOAuthStateSecret, verifyOAuthState } from '@/lib/oauth/state';
import { ensurePublicUserFromAuth } from '@/lib/users/ensurePublicUser';
import { describeDbError } from '@/lib/db/describeDbError';
import { exchangeForLongLivedToken } from '@/lib/instagram/accessToken';
import { instagramLinkTraceId, logInstagramLinkStage } from '@/lib/instagram/linkTrace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type InstagramLoginTokenDataItem = {
  access_token?: string;
  user_id?: number | string;
  permissions?: string | string[];
  token_type?: string;
  expires_in?: number;
};

type InstagramLoginTokenResponse = {
  access_token?: string;
  user_id?: number | string;
  token_type?: string;
  expires_in?: number;
  data?: InstagramLoginTokenDataItem[];
  error_type?: string;
  code?: number;
  error_message?: string;
};

class InstagramOwnershipConflictError extends Error {
  constructor(igAccountId: string) {
    super(`Instagram account ${igAccountId} is already linked to another user`);
    this.name = 'InstagramOwnershipConflictError';
  }
}

async function parseJsonOrNull(response: Response): Promise<unknown> {
  const raw = await response.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function normalizeInstagramLoginToken(payload: unknown): {
  accessToken: string | null;
  userId: string | null;
} {
  if (!payload || typeof payload !== 'object') {
    return { accessToken: null, userId: null };
  }

  const record = payload as Record<string, unknown>;
  const rootAccessToken = typeof record.access_token === 'string' ? record.access_token : null;
  const rootUserId =
    typeof record.user_id === 'string' || typeof record.user_id === 'number' ? String(record.user_id) : null;
  if (rootAccessToken) {
    return { accessToken: rootAccessToken, userId: rootUserId };
  }

  const data = Array.isArray(record.data) ? (record.data as Array<Record<string, unknown>>) : [];
  const first = data[0];
  if (!first) {
    return { accessToken: null, userId: null };
  }

  const dataAccessToken = typeof first.access_token === 'string' ? first.access_token : null;
  const dataUserId =
    typeof first.user_id === 'string' || typeof first.user_id === 'number' ? String(first.user_id) : null;

  return {
    accessToken: dataAccessToken,
    userId: dataUserId,
  };
}

async function subscribeInstagramAccountToApp(input: {
  igAccountId: string;
  accessToken: string;
}): Promise<{ ok: boolean; status?: number }> {
  try {
    const url = new URL(
      `https://graph.instagram.com/v23.0/${encodeURIComponent(input.igAccountId)}/subscribed_apps`
    );
    url.searchParams.set('access_token', input.accessToken);
    url.searchParams.set('subscribed_fields', 'messages,comments');
    const response = await fetch(url.toString(), { method: 'POST' });
    return { ok: response.ok, status: response.status };
  } catch {
    return { ok: false };
  }
}

// Webhooks identify the account by its Instagram professional account ID: `user_id` of GET /me.
// The token exchange's `user_id` and /me's `id` are the app-scoped ID and must never be stored.
// A failure is described only by a fixed reason, the HTTP status and Meta's numeric error code:
// the request URL carries the token, and Meta's message or an exception text may quote it.
async function fetchInstagramAccountId(accessToken: string): Promise<{
  igAccountId: string | null;
  reason?: 'http_error' | 'missing_user_id' | 'network_error';
  status?: number;
  apiErrorCode?: number;
}> {
  try {
    const url = new URL('https://graph.instagram.com/v23.0/me');
    url.searchParams.set('fields', 'user_id');
    url.searchParams.set('access_token', accessToken);
    const response = await fetch(url.toString(), { method: 'GET' });
    const payload = await parseJsonOrNull(response);
    const record = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    if (!response.ok) {
      const apiError =
        record.error && typeof record.error === 'object' ? (record.error as Record<string, unknown>) : null;
      return {
        igAccountId: null,
        reason: 'http_error',
        status: response.status,
        apiErrorCode: typeof apiError?.code === 'number' ? apiError.code : undefined,
      };
    }
    const first = Array.isArray(record.data) ? (record.data[0] as Record<string, unknown> | null | undefined) : null;
    const userId = record.user_id ?? first?.user_id;
    // Strings only: a JSON number of this size has already lost digits to rounding.
    if (typeof userId === 'string' && /^\d+$/.test(userId)) {
      return { igAccountId: userId };
    }
    return { igAccountId: null, reason: 'missing_user_id', status: response.status };
  } catch {
    return { igAccountId: null, reason: 'network_error' };
  }
}

async function upsertInstagramConnection(input: {
  igAccountId: string;
  igUsername?: string | null;
  accessToken?: string | null;
  expiresInSeconds?: number;
  provider: 'instagram_login';
  userId: string;
}) {
  const tokenExpiresAt =
    typeof input.expiresInSeconds === 'number' ? new Date(Date.now() + input.expiresInSeconds * 1000) : null;

  const values = {
    igAccountId: input.igAccountId,
    igUsername: input.igUsername || null,
    accessToken: input.accessToken || null,
    tokenExpiresAt,
    provider: input.provider,
    userId: input.userId,
    status: 'connected' as const,
    updatedAt: new Date(),
  };

  // Never silently move an existing connection to a different owner: only update rows that
  // are unowned or already belong to this user.
  const ownershipAllows = or(isNull(instagramConnections.userId), eq(instagramConnections.userId, input.userId));

  try {
    const upserted = await db
      .insert(instagramConnections)
      .values(values)
      .onConflictDoUpdate({
        target: instagramConnections.igAccountId,
        setWhere: ownershipAllows,
        set: {
          igUsername: input.igUsername || null,
          accessToken: input.accessToken || null,
          tokenExpiresAt,
          provider: input.provider,
          userId: input.userId,
          status: 'connected',
          updatedAt: new Date(),
        },
      })
      .returning({ igAccountId: instagramConnections.igAccountId });

    if (upserted.length === 0) {
      throw new InstagramOwnershipConflictError(input.igAccountId);
    }
  } catch (error) {
    if (error instanceof InstagramOwnershipConflictError) {
      throw error;
    }
    const dbError = error as { code?: string; message?: string };
    const message = dbError?.message || '';
    const noConflictConstraint =
      dbError?.code === '42P10' || message.includes('no unique or exclusion constraint matching the ON CONFLICT');

    if (!noConflictConstraint) {
      throw error;
    }

    console.warn('Instagram connection upsert fallback triggered: missing ON CONFLICT constraint', {
      code: dbError?.code,
    });

    const updated = await db
      .update(instagramConnections)
      .set({
        igUsername: input.igUsername || null,
        accessToken: input.accessToken || null,
        tokenExpiresAt,
        provider: input.provider,
        userId: input.userId,
        status: 'connected',
        updatedAt: new Date(),
      })
      .where(and(eq(instagramConnections.igAccountId, input.igAccountId), ownershipAllows))
      .returning({ igAccountId: instagramConnections.igAccountId });

    if (updated.length === 0) {
      const existing = await db
        .select({ igAccountId: instagramConnections.igAccountId })
        .from(instagramConnections)
        .where(eq(instagramConnections.igAccountId, input.igAccountId))
        .limit(1);
      if (existing.length > 0) {
        throw new InstagramOwnershipConflictError(input.igAccountId);
      }
      await db.insert(instagramConnections).values(values);
    }
  }

  const saved = await db
    .select({ igAccountId: instagramConnections.igAccountId })
    .from(instagramConnections)
    .where(eq(instagramConnections.igAccountId, input.igAccountId))
    .limit(1);

  if (saved.length === 0) {
    throw new Error(`Failed to persist instagram connection for account ${input.igAccountId}`);
  }
}

async function resolveValidConnectionUserId(userId: string): Promise<string> {
  if (!userId) throw new Error('Instagram callback: missing authenticated user ID');
  const ensured = await ensurePublicUserFromAuth({ userId });
  if (!ensured) throw new Error('Instagram callback: authenticated user could not be linked to public.users');
  return userId;
}

export async function GET(request: NextRequest) {
  const response = await handleCallback(request);
  // One-use state: always drop the nonce cookie, whatever the outcome.
  response.cookies.set(OAUTH_NONCE_COOKIE, '', {
    httpOnly: true,
    secure: new URL(request.url).protocol === 'https:',
    sameSite: 'lax',
    path: '/api/instagram/callback',
    maxAge: 0,
  });
  return response;
}

async function handleCallback(request: NextRequest): Promise<NextResponse> {
  const startedAt = Date.now();
  let traceId: string | null = null;
  try {
    const { searchParams } = new URL(request.url);
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const oauthError = searchParams.get('error');
    const oauthErrorReason = searchParams.get('error_description') || searchParams.get('error_reason');

    // Use callback request origin so local testing redirects back correctly.
    const normalizedSiteUrl = new URL(request.url).origin;

    if (oauthError) {
      const errorMessage = encodeURIComponent(oauthErrorReason || oauthError);
      return NextResponse.redirect(
        new URL(`/dashboard?instagramConnected=false&instagramError=${errorMessage}`, normalizedSiteUrl)
      );
    }

    if (!code) {
      return NextResponse.redirect(
        new URL('/dashboard?instagramConnected=false&instagramError=Missing authorization code', normalizedSiteUrl)
      );
    }

    const redirectUri = `${normalizedSiteUrl}/api/instagram/callback`;

    if (!resolvePostgresUrl()) {
      console.error('Instagram callback: POSTGRES_URL not resolved (process.env or Cloudflare bindings)');
      return NextResponse.redirect(
        new URL(
          '/dashboard?instagramConnected=false&instagramError=Database not configured (POSTGRES_URL missing)',
          normalizedSiteUrl
        )
      );
    }

    // State must be signed by us, unexpired, and bound to this browser's nonce cookie.
    // The cookie is cleared on every outcome below, so a state can be used at most once.
    const stateCheck = await verifyOAuthState(state, {
      secret: resolveOAuthStateSecret(),
      expectedNonce: request.cookies.get(OAUTH_NONCE_COOKIE)?.value,
    });
    if (!stateCheck.ok) {
      console.error('Instagram callback rejected: invalid OAuth state', { reason: stateCheck.reason });
      return NextResponse.redirect(
        new URL(
          '/dashboard?instagramConnected=false&instagramError=Invalid or expired login state. Please try again.',
          normalizedSiteUrl
        )
      );
    }
    traceId = await instagramLinkTraceId(stateCheck.payload.nonce);
    logInstagramLinkStage(traceId, 'state_valid', { elapsedMs: Date.now() - startedAt });
    const flow = stateCheck.payload.flow;
    const flowUserId = stateCheck.payload.userId;
    const ownerStartedAt = Date.now();
    let connectionUserId: string;
    try {
      connectionUserId = await resolveValidConnectionUserId(flowUserId);
      logInstagramLinkStage(traceId, 'owner_validated', { elapsedMs: Date.now() - ownerStartedAt });
    } catch (error) {
      logInstagramLinkStage(traceId, 'owner_validation_failed', { elapsedMs: Date.now() - ownerStartedAt });
      console.error('Instagram callback: failed to validate connection owner', {
        traceId,
        errors: describeDbError(error),
      });
      return NextResponse.redirect(new URL(
        '/dashboard?instagramConnected=false&instagramError=Could not verify account owner. Please try again.',
        normalizedSiteUrl
      ));
    }
    const isInstagramLoginFlow = flow === 'instagram_login';
    let webhookSubscriptionFailed = false;
    let webhookSubscriptionError: string | null = null;
    if (isInstagramLoginFlow) {
      const clientId =
        process.env.INSTAGRAM_APP_ID ||
        process.env.NEXT_PUBLIC_INSTAGRAM_CLIENT_ID ||
        process.env.INSTAGRAM_CLIENT_ID ||
        process.env.META_APP_ID ||
        process.env.FACEBOOK_APP_ID;
      const clientSecret =
        process.env.INSTAGRAM_APP_SECRET ||
        process.env.META_APP_SECRET ||
        process.env.FACEBOOK_APP_SECRET;

      if (!clientId || !clientSecret) {
        return NextResponse.redirect(
          new URL(
            '/dashboard?instagramConnected=false&instagramError=Missing Instagram app credentials',
            normalizedSiteUrl
          )
        );
      }

      const formBody = new URLSearchParams();
      formBody.append('client_id', clientId);
      formBody.append('client_secret', clientSecret);
      formBody.append('grant_type', 'authorization_code');
      formBody.append('redirect_uri', redirectUri);
      formBody.append('code', code);

      const tokenStartedAt = Date.now();
      const tokenResponse = await fetch('https://api.instagram.com/oauth/access_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody.toString(),
      });

      const tokenPayload = await parseJsonOrNull(tokenResponse);
      const tokenData = (tokenPayload ?? {}) as InstagramLoginTokenResponse;
      const normalizedToken = normalizeInstagramLoginToken(tokenData);
      logInstagramLinkStage(traceId, 'token_exchanged', {
        status: tokenResponse.status,
        ok: tokenResponse.ok && Boolean(normalizedToken.accessToken),
        elapsedMs: Date.now() - tokenStartedAt,
      });
      if (!tokenResponse.ok || !normalizedToken.accessToken) {
        // Meta can answer 200 without a token. Field names and codes only: a value may be the token
        // or quote the code.
        console.error('Instagram token exchange failed', {
          traceId,
          status: tokenResponse.status,
          contentType: tokenResponse.headers.get('content-type'),
          responseKeys:
            tokenPayload && typeof tokenPayload === 'object' ? Object.keys(tokenPayload).slice(0, 20) : null,
          errorType:
            typeof tokenData.error_type === 'string' && /^[A-Za-z]{1,40}$/.test(tokenData.error_type)
              ? tokenData.error_type
              : null,
          errorCode: typeof tokenData.code === 'number' ? tokenData.code : null,
        });
        return NextResponse.redirect(
          new URL(
            '/dashboard?instagramConnected=false&instagramError=Instagram token exchange failed. Please try again.',
            normalizedSiteUrl
          )
        );
      }

      // The login token lives about one hour. Without the long-lived one the account would go
      // silent within that hour, so a failed exchange fails the link.
      const longLived = await exchangeForLongLivedToken(normalizedToken.accessToken, clientSecret);
      if (!longLived.ok) {
        console.error('Instagram long-lived token exchange failed', {
          traceId,
          status: longLived.status ?? null,
          apiErrorCode: longLived.apiErrorCode ?? null,
        });
        return NextResponse.redirect(
          new URL(
            '/dashboard?instagramConnected=false&instagramError=Could not get a long-lived Instagram token. Please try again.',
            normalizedSiteUrl
          )
        );
      }
      const tokenToStore = longLived.accessToken;
      const tokenExpiresIn = longLived.expiresInSeconds;

      const accountLookup = await fetchInstagramAccountId(tokenToStore);
      const igAccountId = accountLookup.igAccountId;
      if (!igAccountId) {
        console.error('Instagram callback failed: could not read the Instagram professional account ID', {
          traceId,
          reason: accountLookup.reason ?? 'unknown',
          status: accountLookup.status ?? null,
          apiErrorCode: accountLookup.apiErrorCode ?? null,
        });
        return NextResponse.redirect(
          new URL(
            '/dashboard?instagramConnected=false&instagramError=Could not read Instagram account ID. Please try again.',
            normalizedSiteUrl
          )
        );
      }

      logInstagramLinkStage(traceId, 'token_user_id_present');
      const saveStartedAt = Date.now();
      try {
        await upsertInstagramConnection({
          igAccountId,
          accessToken: tokenToStore,
          expiresInSeconds: tokenExpiresIn,
          provider: 'instagram_login',
          userId: connectionUserId,
        });
        logInstagramLinkStage(traceId, 'connection_saved', { elapsedMs: Date.now() - saveStartedAt });
      } catch (error) {
        if (error instanceof InstagramOwnershipConflictError) {
          console.error('Instagram connection refused: account already linked to another user', {
            traceId,
            elapsedMs: Date.now() - saveStartedAt,
          });
          return NextResponse.redirect(
            new URL(
              '/dashboard?instagramConnected=false&instagramError=This Instagram account is already linked to another user',
              normalizedSiteUrl
            )
          );
        }
        console.error('Instagram connection failed: Database write failed while linking Instagram account', {
          traceId,
          elapsedMs: Date.now() - saveStartedAt,
          errors: describeDbError(error),
        });
        return NextResponse.redirect(
          new URL(
            '/dashboard?instagramConnected=false&instagramError=Database write failed while linking Instagram account',
            normalizedSiteUrl
          )
        );
      }

      const subscriptionStartedAt = Date.now();
      const subscriptionResult = await subscribeInstagramAccountToApp({
        igAccountId,
        accessToken: tokenToStore,
      });
      logInstagramLinkStage(traceId, 'webhook_subscription_result', {
        status: subscriptionResult.status,
        ok: subscriptionResult.ok,
        elapsedMs: Date.now() - subscriptionStartedAt,
      });
      if (!subscriptionResult.ok) {
        webhookSubscriptionFailed = true;
        webhookSubscriptionError = `status=${subscriptionResult.status ?? 'n/a'}`;
      }
    } else {
      return NextResponse.redirect(
        new URL(
          '/dashboard?instagramConnected=false&instagramError=Unsupported login state',
          normalizedSiteUrl
        )
      );
    }

    const dashboardUrl = new URL('/dashboard?instagramConnected=true', normalizedSiteUrl);
    if (webhookSubscriptionFailed) {
      dashboardUrl.searchParams.set('instagramWebhookSubscribed', 'false');
      dashboardUrl.searchParams.set(
        'instagramWebhookError',
        webhookSubscriptionError || 'status=n/a'
      );
    }
    logInstagramLinkStage(traceId, 'callback_complete', {
      ok: true,
      elapsedMs: Date.now() - startedAt,
    });
    return NextResponse.redirect(dashboardUrl);
  } catch (error) {
    const normalizedSiteUrl = (() => {
      try {
        return new URL(request.url).origin;
      } catch {
        return process.env.NEXT_PUBLIC_SITE_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://rudolpho-chat.de';
      }
    })();
    const err = error instanceof Error ? error : new Error(String(error));
    console.error('Instagram callback unexpected error:', {
      traceId,
      elapsedMs: Date.now() - startedAt,
      errors: describeDbError(err),
    });
    return NextResponse.redirect(
      new URL('/dashboard?instagramConnected=false&instagramError=Unexpected callback error', normalizedSiteUrl)
    );
  }
}
