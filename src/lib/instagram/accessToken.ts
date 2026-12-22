import { and, eq, gt, isNotNull, lte, sql } from 'drizzle-orm';
import { db } from '@/drizzle';
import { instagramConnections } from '@/drizzle/schema/instagram';

/** Meta's code for a token that is invalid, expired or revoked: retrying cannot help. */
const INVALID_TOKEN_CODE = 190;
const REFRESH_AHEAD_MS = 10 * 24 * 60 * 60 * 1000;
/** Three calls of at most 15 s end before the next cron run starts. */
const MAX_REFRESHES_PER_RUN = 3;

export type TokenResult =
  | { ok: true; accessToken: string; expiresInSeconds: number }
  | { ok: false; status?: number; apiErrorCode?: number }; // no status: the request itself failed

/** Trades the one-hour token of the OAuth login for one that lives about 60 days. */
export function exchangeForLongLivedToken(shortLivedToken: string, appSecret: string): Promise<TokenResult> {
  return requestToken('access_token', {
    grant_type: 'ig_exchange_token',
    client_secret: appSecret,
    access_token: shortLivedToken,
  });
}

/** Renews a long-lived token. Meta accepts tokens that are at least 24 hours old and not expired. */
export function refreshLongLivedToken(accessToken: string): Promise<TokenResult> {
  return requestToken('refresh_access_token', { grant_type: 'ig_refresh_token', access_token: accessToken });
}

/**
 * Never throws and never returns Meta's message or an exception text: the request URL
 * carries the token, and either of them may quote it.
 */
async function requestToken(path: string, query: Record<string, string>): Promise<TokenResult> {
  let status: number | undefined;
  try {
    const url = new URL(`https://graph.instagram.com/${path}`);
    url.search = new URLSearchParams(query).toString();
    const response = await fetch(url.toString(), { method: 'GET', signal: AbortSignal.timeout(15_000) });
    status = response.status;

    const payload = (await response.json()) as {
      access_token?: unknown;
      expires_in?: unknown;
      error?: { code?: unknown };
    } | null;
    if (!response.ok) {
      const code = payload?.error?.code;
      return typeof code === 'number' ? { ok: false, status, apiErrorCode: code } : { ok: false, status };
    }

    const accessToken = payload?.access_token;
    const expiresIn = payload?.expires_in;
    if (typeof accessToken !== 'string' || accessToken === '') return { ok: false, status };
    if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) return { ok: false, status };
    return { ok: true, accessToken, expiresInSeconds: expiresIn };
  } catch {
    return status === undefined ? { ok: false } : { ok: false, status };
  }
}

/**
 * Renews tokens that expire within 10 days, a few per run and in random order so that failing
 * rows cannot starve the others. A token Meta calls invalid disconnects the account; any other
 * failure leaves the row for the next run.
 */
export async function refreshExpiringInstagramTokens(): Promise<void> {
  const now = new Date();
  const due = await db
    .select({ igAccountId: instagramConnections.igAccountId, accessToken: instagramConnections.accessToken })
    .from(instagramConnections)
    .where(
      and(
        eq(instagramConnections.status, 'connected'),
        isNotNull(instagramConnections.accessToken),
        gt(instagramConnections.tokenExpiresAt, now),
        lte(instagramConnections.tokenExpiresAt, new Date(now.getTime() + REFRESH_AHEAD_MS))
      )
    )
    .orderBy(sql`random()`)
    .limit(MAX_REFRESHES_PER_RUN);

  for (const { igAccountId, accessToken } of due) {
    if (!accessToken) continue;
    const result = await refreshLongLivedToken(accessToken);

    if (!result.ok) {
      console.error('Instagram token refresh failed', {
        igAccountId,
        status: result.status ?? null,
        apiErrorCode: result.apiErrorCode ?? null,
      });
      if (result.apiErrorCode !== INVALID_TOKEN_CODE) continue;
    }

    // Only the row that still holds the token we read: a relink in the meantime wins.
    await db
      .update(instagramConnections)
      .set(
        result.ok
          ? {
              accessToken: result.accessToken,
              tokenExpiresAt: new Date(Date.now() + result.expiresInSeconds * 1000),
              updatedAt: new Date(),
            }
          : { status: 'disconnected', accessToken: null, updatedAt: new Date() }
      )
      .where(
        and(eq(instagramConnections.igAccountId, igAccountId), eq(instagramConnections.accessToken, accessToken))
      );
  }
}
