import assert from 'node:assert/strict';
import test from 'node:test';
import { inspect } from 'node:util';
import { NextRequest } from 'next/server';
import { computeInstagramWebhookSignature } from '@/lib/instagram/webhookSignature';
import { POST } from './route';

test('unreachable database answers 503 so Meta redelivers', async () => {
  const previous = {
    POSTGRES_URL: process.env.POSTGRES_URL,
    INSTAGRAM_APP_SECRET: process.env.INSTAGRAM_APP_SECRET,
  };
  const original = { error: console.error, warn: console.warn, log: console.log };
  const logs: string[] = [];
  const collect = (...args: unknown[]) => {
    logs.push(inspect(args, { depth: null }));
  };
  process.env.POSTGRES_URL = 'postgresql://test:test@127.0.0.1:1/test?connect_timeout=1';
  process.env.INSTAGRAM_APP_SECRET = 'local-test-app-secret';
  console.error = collect;
  console.warn = collect;
  console.log = collect;
  try {
    const body = JSON.stringify({
      object: 'instagram',
      entry: [
        {
          id: '17841000000000001',
          messaging: [
            {
              sender: { id: '42' },
              recipient: { id: '17841000000000001' },
              timestamp: 1_700_000_000_000,
              message: { mid: 'mid-unreachable', text: 'private message text' },
            },
          ],
        },
      ],
    });
    const response = await POST(
      new NextRequest('https://example.test/api/instagram/webhook', {
        method: 'POST',
        body,
        headers: { 'x-hub-signature-256': await computeInstagramWebhookSignature(body, 'local-test-app-secret') },
      })
    );
    assert.equal(response.status, 503);
    assert.equal(((await response.json()) as { received: boolean }).received, false);
    assert.match(logs.join('\n'), /ECONNREFUSED/);
    assert.ok(!logs.join('\n').includes('private message text'), 'never log the message text');
  } finally {
    Object.assign(console, original);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
