import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { TelegramClient } from 'telegram';
import { AuthKey } from 'telegram/crypto/AuthKey.js';
import { Api } from 'telegram/tl/index.js';

import { gramjsCompleteLogin, gramjsSendLoginCode } from './gramjsUserClient';

test('login signs in with the same auth key that requested the code', async (t) => {
  process.env.TELEGRAM_API_ID = '12345';
  process.env.TELEGRAM_API_HASH = 'test-hash';

  // Stands in for the network: like gramjs, connect() keeps a stored auth key and creates one otherwise.
  t.mock.method(TelegramClient.prototype, 'connect', async function (this: TelegramClient) {
    await this.session.load();
    if (!this.session.authKey?.getKey()) {
      const key = new AuthKey();
      await key.setKey(randomBytes(256));
      this.session.setDC(2, '149.154.167.51', 443);
      this.session.authKey = key;
    }
    return true;
  });
  t.mock.method(TelegramClient.prototype, 'disconnect', async () => {});

  // Stands in for Telegram: the code hash is only valid on the auth key it was issued to.
  let issuedTo: string | undefined;
  t.mock.method(TelegramClient.prototype, 'invoke', async function (this: TelegramClient, request: unknown) {
    const authKey = this.session.authKey!.getKey()!.toString('hex');
    if (request instanceof Api.auth.SendCode) {
      issuedTo = authKey;
      return new Api.auth.SentCode({ type: new Api.auth.SentCodeTypeApp({ length: 5 }), phoneCodeHash: 'hash-1' });
    }
    if (authKey !== issuedTo) throw new Error('400: PHONE_CODE_EXPIRED');
    return new Api.auth.Authorization({ user: new Api.User({ id: 42 as never, username: 'Marco' }) });
  });

  const sent = await gramjsSendLoginCode('+4915100000000');
  const login = await gramjsCompleteLogin({
    sessionString: sent.sessionString,
    phoneNumber: '+4915100000000',
    phoneCodeHash: sent.phoneCodeHash,
    phoneCode: '12345',
  });

  assert.equal(login.telegramUserId, '42');
  assert.equal(login.telegramUsername, 'marco');
});
