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
