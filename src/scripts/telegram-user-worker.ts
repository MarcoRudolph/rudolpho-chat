/**
 * Long-running MTProto worker: receives Telegram user-account DMs and enqueues
 * rows in telegram_dm_pending (same shape as the former bot webhook).
 *
 * Sessions are reconciled every TELEGRAM_SESSION_RECONCILE_MS (default 60s): a login that
 * completes after startup gets a listener, disconnected/replaced sessions are stopped. The
 * worker no longer exits when there are no sessions (review #12).
 * Health: GET /healthz (or /) = liveness; GET /readyz = 200 only if the last session
 * reconcile succeeded recently and every connected, authorized session has a live listener.
 * Replies are sent by /api/telegram/process-pending, which runs on the cron schedule and only
 * processes jobs whose persisted due time has passed; the trigger below just shortens latency.
 *
 * Run:
 *   POSTGRES_URL=... TELEGRAM_SESSION_SECRET=... TELEGRAM_API_ID=... TELEGRAM_API_HASH=... \
 *   APP_BASE_URL=https://your-app.com TELEGRAM_CRON_SECRET=... \
 *   npx tsx src/scripts/telegram-user-worker.ts
 */
import { createServer } from 'node:http';

import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { TelegramClient } from 'telegram';
import { NewMessage } from 'telegram/events';
import type { NewMessageEvent } from 'telegram/events';
import { StringSession } from 'telegram/sessions/StringSession.js';

import * as schema from '../drizzle/schema';
import { telegramUserSessions } from '../drizzle/schema/telegram';
import {
  recordTelegramMessage,
  type TelegramStoredMessageInput,
} from '../lib/telegram/telegramPipeline';
import { decryptSessionString } from '../lib/telegram/sessionCrypto';
import { enqueueTelegramDm } from '../lib/telegram/telegramQueue';

function requireEnv(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing env ${name}`);
  return v;
}

async function triggerProcessPending(): Promise<void> {
  const base = process.env.APP_BASE_URL?.replace(/\/$/, '');
  const secret =
    process.env.TELEGRAM_CRON_SECRET ||
    process.env.INSTAGRAM_CRON_SECRET ||
    process.env.CRON_SECRET;
  if (!base || !secret) return;
  try {
    await fetch(`${base}/api/telegram/process-pending`, {
      method: 'POST',
      headers: { 'x-cron-secret': secret },
    });
  } catch (e) {
    console.error('[telegram-worker] process-pending trigger failed', e);
  }
}

type Listener = { client: TelegramClient; sessionUpdatedAt: number };

const RECONCILE_MS = Number(process.env.TELEGRAM_SESSION_RECONCILE_MS) || 60_000;

async function main(): Promise<void> {
  const connectionString = requireEnv('POSTGRES_URL');
  const apiId = Number(requireEnv('TELEGRAM_API_ID'));
  const apiHash = requireEnv('TELEGRAM_API_HASH');

  const pool = new Pool({ connectionString });
  const db = drizzle(pool, { schema });

  const listeners = new Map<string, Listener>(); // keyed by app user id
  const startFailures = new Map<string, string>(); // user id → reason (decrypt/connect errors)
  const unauthorized = new Set<string>(); // sessions Telegram no longer accepts
  const unauthorizedAt = new Map<string, number>(); // session updated_at when found unauthorized
  let expectedSessions = 0;
  let lastReconcileOkAt = 0;
  let reconciling = false;

  function handlerFor(appUserId: string) {
    return async (event: NewMessageEvent) => {
      if (!event.isPrivate) return;
      const msg = event.message;
      if (!msg || msg.out) return;
      const text = msg.text;
      if (!text || !String(text).trim()) return;

      const chatIdStr = String(event.chatId);
      const fromId = msg.senderId != null ? String(msg.senderId) : null;
      const messageId = Number(msg.id);

      const threadKey = `dm:${chatIdStr}`;
      const platformMessageId = `${chatIdStr}:${messageId}`;
      const sentAtMs = msg.date ? Number(msg.date) * 1000 : Date.now();

      const payload: TelegramStoredMessageInput = {
        userId: appUserId,
        threadKey,
        platformMessageId,
        messageKind: 'dm',
        direction: 'incoming',
        senderTelegramUserId: fromId,
        recipientTelegramUserId: null,
        chatId: chatIdStr,
        messageText: String(text),
        sentAt: new Date(sentAtMs).toISOString(),
        rawPayload: { gramjs: { id: messageId, chatId: chatIdStr } },
        participantTelegramUserId: fromId,
        telegramMessageId: messageId,
      };

      try {
        const { inserted, threadState } = await recordTelegramMessage(payload);
        if (!inserted) return;
        // Idempotent; if this throws, process-pending's orphan reconciler re-enqueues it.
        await enqueueTelegramDm(payload, threadState, 'dm_private');
        void triggerProcessPending();
      } catch (e) {
        console.error('[telegram-worker] enqueue failed', appUserId, e);
      }
    };
  }

  async function stopListener(userId: string, reason: string) {
    const l = listeners.get(userId);
    if (!l) return;
    listeners.delete(userId);
    try {
      await l.client.disconnect();
    } catch {
      /* ignore */
    }
    console.log('[telegram-worker] stopped listener', { userId, reason });
  }

  async function startListener(userId: string, encryptedSession: string, sessionUpdatedAt: number) {
    let sessionString: string;
    try {
      sessionString = decryptSessionString(encryptedSession);
    } catch (e) {
      startFailures.set(userId, `decrypt failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }

    const client = new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
      connectionRetries: 10,
    });
    client.addEventHandler(handlerFor(userId), new NewMessage({ incoming: true }));

    try {
      await client.connect();
      if (!(await client.checkAuthorization())) {
        unauthorized.add(userId);
        console.warn('[telegram-worker] session not authorized for user', userId);
        await client.disconnect();
        return;
      }
    } catch (e) {
      startFailures.set(userId, `connect failed: ${e instanceof Error ? e.message : String(e)}`);
      try {
        await client.disconnect();
      } catch {
        /* ignore */
      }
      return;
    }

    listeners.set(userId, { client, sessionUpdatedAt });
    console.log('[telegram-worker] listening as app user', userId);
  }

  /** Brings the listener set in line with telegram_user_sessions (status = 'connected'). */
  async function reconcileSessions() {
    if (reconciling) return;
    reconciling = true;
    try {
      const rows = await db
        .select({
          userId: telegramUserSessions.userId,
          encryptedSession: telegramUserSessions.encryptedSession,
          updatedAt: telegramUserSessions.updatedAt,
        })
        .from(telegramUserSessions)
        .where(eq(telegramUserSessions.status, 'connected'));

      const wanted = new Map<string, { encryptedSession: string; updatedAt: number }>();
      for (const row of rows) {
        if (row.userId && row.encryptedSession) {
          wanted.set(row.userId, { encryptedSession: row.encryptedSession, updatedAt: row.updatedAt.getTime() });
        }
      }
      expectedSessions = wanted.size;

      for (const userId of [...listeners.keys()]) {
        const w = wanted.get(userId);
        if (!w) await stopListener(userId, 'session no longer connected');
        else if (w.updatedAt !== listeners.get(userId)?.sessionUpdatedAt) await stopListener(userId, 'session replaced');
      }
      for (const userId of [...unauthorized]) {
        if (!wanted.has(userId)) unauthorized.delete(userId);
      }

      for (const [userId, w] of wanted) {
        if (listeners.has(userId)) continue;
        // An unauthorized session is retried only after the row changes (new login).
        if (unauthorized.has(userId) && w.updatedAt === unauthorizedAt.get(userId)) continue;
        unauthorized.delete(userId);
        startFailures.delete(userId);
        await startListener(userId, w.encryptedSession, w.updatedAt);
        if (unauthorized.has(userId)) unauthorizedAt.set(userId, w.updatedAt);
      }

      lastReconcileOkAt = Date.now();
    } catch (e) {
      console.error('[telegram-worker] session reconcile failed', e);
    } finally {
      reconciling = false;
    }
  }

  function readiness() {
    const live = [...listeners.values()].filter((l) => l.client.connected).length;
    const fresh = Date.now() - lastReconcileOkAt < RECONCILE_MS * 3;
    const expectedLive = expectedSessions - unauthorized.size;
    return {
      ready: fresh && startFailures.size === 0 && live >= expectedLive,
      listeners: live,
      expectedSessions,
      unauthorized: unauthorized.size,
      startFailures: Object.fromEntries(startFailures),
      lastReconcileOkAt: lastReconcileOkAt ? new Date(lastReconcileOkAt).toISOString() : null,
    };
  }

  const portRaw = process.env.PORT?.trim();
  if (portRaw) {
    const port = Number(portRaw);
    if (Number.isFinite(port) && port > 0) {
      createServer((req, res) => {
        if (req.url?.startsWith('/readyz')) {
          const r = readiness();
          res.writeHead(r.ready ? 200 : 503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(r));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      }).listen(port, '0.0.0.0', () => {
        console.log('[telegram-worker] health on', port);
      });
    }
  }

  await reconcileSessions();
  if (listeners.size === 0) {
    console.warn('[telegram-worker] no connected sessions yet; waiting for logins');
  }
  const timer = setInterval(() => void reconcileSessions(), RECONCILE_MS);

  const shutdown = async () => {
    clearInterval(timer);
    for (const userId of [...listeners.keys()]) await stopListener(userId, 'shutdown');
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
