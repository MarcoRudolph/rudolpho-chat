// A short, one-way correlation key shared by OAuth start and callback. Never log the nonce.
export async function instagramLinkTraceId(nonce: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce)));
  return Array.from(digest.slice(0, 12), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

type LinkStage =
  | 'oauth_started'
  | 'state_valid'
  | 'owner_validated'
  | 'owner_validation_failed'
  | 'token_exchanged'
  | 'token_user_id_present'
  | 'connection_saved'
  | 'webhook_subscription_result'
  | 'callback_complete';

// Only fixed stage names and numeric/boolean diagnostics enter these structured logs.
export function logInstagramLinkStage(
  traceId: string,
  stage: LinkStage,
  fields: { elapsedMs?: number; status?: number; ok?: boolean } = {},
): void {
  const event = { traceId, stage, ...fields };
  if (stage === 'owner_validation_failed' || fields.ok === false) console.error('[instagram-link]', event);
  else console.log('[instagram-link]', event);
}
