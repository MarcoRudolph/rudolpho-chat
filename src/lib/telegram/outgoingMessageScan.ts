/**
 * Pure scan used to reconcile an ambiguous Telegram send (review #11, defect 2).
 *
 * The caller feeds messages oldest → newest starting at the send attempt. Only a scan that
 * reaches the end of the chat may answer `not_found`; a scan stopped by the safety cap answers
 * `truncated`, which the pipeline treats as unknown (manual review, never re-sent).
 */

export const OUTGOING_SCAN_MAX = 2000;

export type OutgoingLookup =
  | { kind: 'found'; messageId: number }
  | { kind: 'not_found'; scanned: number }
  | { kind: 'truncated'; scanned: number };

export type MessageLike = {
  id: number | string | { toString(): string };
  out?: boolean;
  message?: string;
  date?: number;
  replyTo?: { replyToMsgId?: number } | null;
};

export type OutgoingCriteria = {
  /** Text as Telegram stores it (after the client's parse mode has been applied). */
  expectedText: string;
  sinceEpochSec: number;
  replyToMsgId?: number;
};

export function isMatchingOutgoing(m: MessageLike, c: OutgoingCriteria): boolean {
  return (
    m.out === true &&
    typeof m.date === 'number' &&
    m.date >= c.sinceEpochSec &&
    typeof m.message === 'string' &&
    m.message.trim() === c.expectedText.trim() &&
    (c.replyToMsgId === undefined || m.replyTo?.replyToMsgId === c.replyToMsgId)
  );
}

export async function scanForOutgoingMessage(
  messages: AsyncIterable<MessageLike>,
  criteria: OutgoingCriteria,
  max: number = OUTGOING_SCAN_MAX
): Promise<OutgoingLookup> {
  let scanned = 0;
  for await (const m of messages) {
    if (scanned >= max) return { kind: 'truncated', scanned };
    scanned += 1;
    if (isMatchingOutgoing(m, criteria)) return { kind: 'found', messageId: Number(m.id) };
  }
  return { kind: 'not_found', scanned };
}
