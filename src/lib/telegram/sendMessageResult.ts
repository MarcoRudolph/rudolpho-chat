import { Api } from 'telegram/tl/index.js';

import type { SendResult } from '@/lib/outbound/outboundReplies';

/**
 * Pulls the new message id out of a raw `messages.SendMessage` result (Hermes defect #2, randomId
 * guard). Mirrors what gramjs does internally, without its private `_getResponseMessage`:
 * - `UpdateShortSentMessage` carries the id directly.
 * - `Updates` / `UpdatesCombined` carry an `UpdateMessageID` that maps our `randomId` to the id.
 * Anything else throws; the caller treats that as an ambiguous send (reconcile decides).
 */
export function extractSentMessageId(result: unknown, randomId: string): number {
  if (result instanceof Api.UpdateShortSentMessage) return result.id;
  if (result instanceof Api.Updates || result instanceof Api.UpdatesCombined) {
    for (const update of result.updates) {
      if (update instanceof Api.UpdateMessageID && update.randomId?.toString() === randomId) {
        return update.id;
      }
    }
    throw new Error(`SendMessage result has no UpdateMessageID for randomId ${randomId}`);
  }
  const name = (result as { className?: unknown } | null)?.className;
  throw new Error(`Unexpected SendMessage result: ${typeof name === 'string' ? name : typeof result}`);
}

type SendFailure = Exclude<SendResult, { kind: 'sent' }>;

/**
 * Maps a send error to the outbound state machine.
 * - RANDOM_ID_DUPLICATE: Telegram already has a message with this random_id, i.e. an earlier
 *   attempt was delivered. Must NOT refund or retry → `unknown`, so the next run reconciles to `sent`.
 *   Matched on the message (its numeric code is not pinned down), and checked before the code branch.
 * - Any other gramjs RPCError (numeric `code`): Telegram answered, nothing delivered →
 *   `rejected`, retryable for FLOOD_WAIT (420) and server errors (>= 500).
 * - Everything else (timeouts, dropped connections, unexpected results) → `unknown`.
 */
export function classifyTelegramSendError(error: unknown): SendFailure {
  const message = error instanceof Error ? error.message : String(error);
  const errorMessage = (error as { errorMessage?: unknown } | null)?.errorMessage;
  if (errorMessage === 'RANDOM_ID_DUPLICATE' || /\bRANDOM_ID_DUPLICATE\b/.test(message)) {
    return { kind: 'unknown', error: `RANDOM_ID_DUPLICATE (earlier attempt delivered): ${message}` };
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'number') {
    return { kind: 'rejected', error: message, retryable: code === 420 || code >= 500 };
  }
  return { kind: 'unknown', error: message };
}
