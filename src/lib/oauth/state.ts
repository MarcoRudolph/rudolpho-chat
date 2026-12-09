/**
 * Signed OAuth `state` tokens.
 *
 * Format: base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload)).
 * The payload carries an expiry and a random nonce. The nonce is also stored in an
 * HttpOnly cookie on the initiating browser, so the callback can prove the state was
 * issued to *this* browser session, and clearing the cookie makes the state one-use.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const OAUTH_STATE_TTL_SECONDS = 10 * 60;
export const OAUTH_NONCE_COOKIE = 'ig_oauth_nonce';

export type OAuthStatePayload = {
  flow: string;
  userId: string;
  nonce: string;
  exp: number; // unix seconds
};

export type OAuthStateVerifyResult =
  | { ok: true; payload: OAuthStatePayload }
  | {
      ok: false;
      reason: 'missing_state' | 'missing_secret' | 'malformed' | 'bad_signature' | 'expired' | 'nonce_mismatch';
    };

type EnvLike = Record<string, string | undefined>;

/**
 * Dedicated OAUTH_STATE_SECRET is preferred; falls back to the Instagram app secret,
 * which the callback already requires for the token exchange.
 */
export function resolveOAuthStateSecret(env: EnvLike = process.env): string | null {
  const secret =
    env.OAUTH_STATE_SECRET || env.INSTAGRAM_APP_SECRET || env.META_APP_SECRET || env.FACEBOOK_APP_SECRET;
  return secret && secret.trim().length > 0 ? secret : null;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let base64: string;
  if (typeof Buffer !== 'undefined') {
    base64 = Buffer.from(bytes).toString('base64');
  } else {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    base64 = btoa(binary);
  }
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) throw new Error('invalid base64url');
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  if (typeof Buffer !== 'undefined') {
    return Uint8Array.from(Buffer.from(padded, 'base64'));
  }
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`oauth-state.v1:${data}`)));
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function generateOAuthNonce(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function signOAuthState(
  input: { flow: string; userId: string; nonce: string; ttlSeconds?: number; now?: number },
  secret: string
): Promise<string> {
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  const payload: OAuthStatePayload = {
    flow: input.flow,
    userId: input.userId,
    nonce: input.nonce,
    exp: nowSeconds + (input.ttlSeconds ?? OAUTH_STATE_TTL_SECONDS),
  };
  const encodedPayload = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signature = bytesToBase64Url(await hmac(secret, encodedPayload));
  return `${encodedPayload}.${signature}`;
}

export async function verifyOAuthState(
  rawState: string | null | undefined,
  options: { secret: string | null | undefined; expectedNonce: string | null | undefined; now?: number }
): Promise<OAuthStateVerifyResult> {
  if (!rawState) return { ok: false, reason: 'missing_state' };
  if (!options.secret) return { ok: false, reason: 'missing_secret' };

  const parts = rawState.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'malformed' };
  const [encodedPayload, encodedSignature] = parts as [string, string];

  let providedSignature: Uint8Array;
  try {
    providedSignature = base64UrlToBytes(encodedSignature);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const expectedSignature = await hmac(options.secret, encodedPayload);
  if (!timingSafeEqual(expectedSignature, providedSignature)) return { ok: false, reason: 'bad_signature' };

  let payload: OAuthStatePayload;
  try {
    payload = JSON.parse(decoder.decode(base64UrlToBytes(encodedPayload))) as OAuthStatePayload;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (
    !payload ||
    typeof payload.flow !== 'string' ||
    typeof payload.userId !== 'string' ||
    payload.userId.length === 0 ||
    typeof payload.nonce !== 'string' ||
    typeof payload.exp !== 'number'
  ) {
    return { ok: false, reason: 'malformed' };
  }

  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  if (payload.exp <= nowSeconds) return { ok: false, reason: 'expired' };

  if (
    !options.expectedNonce ||
    !timingSafeEqual(encoder.encode(payload.nonce), encoder.encode(options.expectedNonce))
  ) {
    return { ok: false, reason: 'nonce_mismatch' };
  }

  return { ok: true, payload };
}
