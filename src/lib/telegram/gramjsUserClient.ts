import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/StringSession.js';
import { Api } from 'telegram/tl/index.js';
import { generateRandomLong, returnBigInt } from 'telegram/Helpers.js';

import { getTelegramApiCredentials } from './gramjsConfig';
import { OUTGOING_SCAN_MAX, type OutgoingLookup, scanForOutgoingMessage } from './outgoingMessageScan';
import { extractSentMessageId } from './sendMessageResult';

/** A fresh signed int64 `random_id` for messages.SendMessage, as a decimal string (stored in outbound_replies). */
export function newTelegramRandomId(): string {
  return generateRandomLong(true).toString();
}

/**
 * The text + entities Telegram stores for `text`. gramjs `sendMessage` applies the client's parse
 * mode (markdown by default), stripping formatting marks. Send and reconcile both use this, so the
 * reconcile compare can never drift from what was actually sent.
 */
function parseOutgoingText(client: TelegramClient, text: string): [string, Api.TypeMessageEntity[]] {
  const parseMode = client.parseMode;
  return parseMode ? parseMode.parse(text) : [text, []];
}

/** Telegram binds a login code to the auth key that requested it, so sign-in must reuse that session. */
function newLoginClient(sessionString = ''): TelegramClient {
  const { apiId, apiHash } = getTelegramApiCredentials();
  return new TelegramClient(new StringSession(sessionString), apiId, apiHash, { connectionRetries: 3 });
}

export async function gramjsSendLoginCode(phoneNumber: string): Promise<{
  phoneCodeHash: string;
  isCodeViaApp: boolean;
  /** Pre-login session; pass it to gramjsCompleteLogin. */
  sessionString: string;
}> {
  const client = newLoginClient();
  await client.connect();
  try {
    const { apiId, apiHash } = getTelegramApiCredentials();
    const res = await client.sendCode({ apiId, apiHash }, phoneNumber, false);
    if (typeof res.phoneCodeHash !== 'string') {
      throw new Error('Telegram did not return phoneCodeHash');
    }
    return {
      phoneCodeHash: res.phoneCodeHash,
      isCodeViaApp: Boolean(res.isCodeViaApp),
      sessionString: String(client.session.save()),
    };
  } finally {
    await client.disconnect();
  }
}

export async function gramjsCompleteLogin(params: {
  sessionString: string;
  phoneNumber: string;
  phoneCodeHash: string;
  phoneCode: string;
}): Promise<{
  sessionString: string;
  telegramUserId: string;
  telegramUsername: string | null;
}> {
  const client = newLoginClient(params.sessionString);
  await client.connect();
  try {
    const auth = await client.invoke(
      new Api.auth.SignIn({
        phoneNumber: params.phoneNumber,
        phoneCodeHash: params.phoneCodeHash,
        phoneCode: params.phoneCode.trim(),
      })
    );
    if (auth instanceof Api.auth.AuthorizationSignUpRequired) {
      throw new Error('New Telegram sign-up is not supported; use an existing account');
    }
    const user = auth.user;
    if (!(user instanceof Api.User)) {
      throw new Error('Unexpected Telegram authorization result');
    }
    const sessionString = String(client.session.save());
    const telegramUserId = String(user.id);
    const telegramUsername =
      user.username && typeof user.username === 'string' ? user.username.toLowerCase() : null;
    return { sessionString, telegramUserId, telegramUsername };
  } finally {
    await client.disconnect();
  }
}

export async function gramjsSendMessageAsUser(params: {
  sessionString: string;
  peerId: string | number;
  text: string;
  replyToMsgId?: number;
  /**
   * Fixed `random_id` (signed int64 as a string), reused on every attempt for this reply, so a
   * duplicate send is rejected by Telegram with RANDOM_ID_DUPLICATE (Hermes defect #2 guard).
   */
  randomId?: string | null;
}): Promise<{ messageId: number }> {
  const { apiId, apiHash } = getTelegramApiCredentials();
  const client = new TelegramClient(new StringSession(params.sessionString), apiId, apiHash, {
    connectionRetries: 3,
  });
  await client.connect();
  try {
    if (params.randomId) {
      // Same request gramjs's sendMessage builds (client/messages.js), plus our own randomId.
      const peer = await client.getInputEntity(params.peerId);
      const [message, entities] = parseOutgoingText(client, params.text);
      const result = await client.invoke(
        new Api.messages.SendMessage({
          peer,
          message,
          entities,
          randomId: returnBigInt(params.randomId),
          replyTo: params.replyToMsgId ? new Api.InputReplyToMessage({ replyToMsgId: params.replyToMsgId }) : undefined,
          noWebpage: false, // sendMessage default: linkPreview = true
        })
      );
      return { messageId: extractSentMessageId(result, params.randomId) };
    }
    // Legacy rows without a stored randomId (should not happen after the claim assigns one).
    const msg = await client.sendMessage(params.peerId, {
      message: params.text,
      replyTo: params.replyToMsgId,
    });
    const id = typeof msg.id === 'number' ? msg.id : Number(msg.id);
    return { messageId: id };
  } finally {
    await client.disconnect();
  }
}

/**
 * Reconciles an ambiguous send (review #11): walks the chat forward from `sinceEpochSec` to the
 * newest message, looking for an outgoing message with this text.
 * - `found`: the earlier attempt delivered.
 * - `not_found`: every message since the attempt was checked; it did not deliver.
 * - `truncated`: stopped at OUTGOING_SCAN_MAX; NOT a "not sent" answer (caller must not re-send).
 */
export async function gramjsFindOutgoingMessage(params: {
  sessionString: string;
  peerId: string | number;
  text: string;
  sinceEpochSec: number;
  replyToMsgId?: number;
}): Promise<OutgoingLookup> {
  const { apiId, apiHash } = getTelegramApiCredentials();
  const client = new TelegramClient(new StringSession(params.sessionString), apiId, apiHash, {
    connectionRetries: 3,
  });
  await client.connect();
  try {
    // Compare against the parsed text Telegram stores (formatting marks stripped), not the raw reply.
    const [expectedText] = parseOutgoingText(client, params.text);
    const messages = client.iterMessages(params.peerId, {
      reverse: true,
      offsetDate: params.sinceEpochSec - 1,
      limit: OUTGOING_SCAN_MAX + 1, // one extra lets the scan tell "complete" from "capped"
    });
    return await scanForOutgoingMessage(
      messages,
      { expectedText, sinceEpochSec: params.sinceEpochSec, replyToMsgId: params.replyToMsgId },
      OUTGOING_SCAN_MAX
    );
  } finally {
    await client.disconnect();
  }
}
