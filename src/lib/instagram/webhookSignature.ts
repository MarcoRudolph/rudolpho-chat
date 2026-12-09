export type WebhookSignatureResult =
  | { ok: true }
  | { ok: false; reason: 'missing_app_secret' | 'missing_signature' | 'malformed_signature' | 'invalid_signature' };

type EnvLike = Record<string, string | undefined>;

export function resolveInstagramAppSecret(env: EnvLike = process.env): string | null {
  const secret = env.INSTAGRAM_APP_SECRET || env.META_APP_SECRET || env.FACEBOOK_APP_SECRET;
  return secret && secret.trim().length > 0 ? secret : null;
}

function hexToBytes(hex: string): Uint8Array | null {
  const normalized = hex.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length % 2 !== 0 || !/^[0-9a-f]+$/.test(normalized)) {
    return null;
  }
  const bytes = new Uint8Array(normalized.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export async function computeInstagramWebhookSignature(rawBody: string, appSecret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(rawBody)));
  return `sha256=${Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Verifies Meta's `x-hub-signature-256` header. Fails closed: a missing secret or
 * missing header is a rejection, never a skip.
 */
export async function verifyInstagramWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  appSecret: string | null | undefined
): Promise<WebhookSignatureResult> {
  if (!appSecret) return { ok: false, reason: 'missing_app_secret' };
  if (!signatureHeader) return { ok: false, reason: 'missing_signature' };

  const separator = signatureHeader.indexOf('=');
  const algorithm = separator > 0 ? signatureHeader.slice(0, separator) : '';
  const provided = hexToBytes(separator > 0 ? signatureHeader.slice(separator + 1) : '');
  if (algorithm !== 'sha256' || !provided) return { ok: false, reason: 'malformed_signature' };

  const expectedHex = (await computeInstagramWebhookSignature(rawBody, appSecret)).slice('sha256='.length);
  const expected = hexToBytes(expectedHex) as Uint8Array;
  return timingSafeEqual(expected, provided) ? { ok: true } : { ok: false, reason: 'invalid_signature' };
}
