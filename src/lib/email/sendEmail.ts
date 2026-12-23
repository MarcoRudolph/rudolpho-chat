const RESEND_URL = 'https://api.resend.com/emails';
const REQUEST_TIMEOUT_MS = 10_000;
const DISPLAY_NAME = 'rudolpho-chat';
const REQUESTED_SENDER = 'info@rudolpho-ai.de';
const SAFE_ERROR_NAME = /^[a-z_]{1,40}$/;

export type EmailContent = { subject: string; html: string };
export type EmailSender = 'requested' | 'fallback';
export type EmailResult =
  /** Now or earlier under the same key. */
  | { kind: 'accepted' }
  /** Definitely not sent. */
  | { kind: 'rejected'; reason: string }
  /** May have been sent. */
  | { kind: 'unknown'; reason: string };

/** Resend's error name, or `unknown_error`. Its `message` can contain addresses and is never used. */
async function readErrorName(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { name?: unknown } | null;
    return typeof body?.name === 'string' && SAFE_ERROR_NAME.test(body.name) ? body.name : 'unknown_error';
  } catch {
    return 'unknown_error';
  }
}

async function postEmail(
  apiKey: string,
  from: string,
  idempotencyKey: string,
  email: EmailContent & { to: string }
): Promise<{ result: EmailResult; status?: number }> {
  let response: Response;
  try {
    response = await fetch(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        from: `${DISPLAY_NAME} <${from}>`,
        to: email.to,
        reply_to: REQUESTED_SENDER,
        subject: email.subject,
        html: email.html,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = (error as { name?: unknown } | null)?.name === 'TimeoutError';
    return { result: { kind: 'unknown', reason: timedOut ? 'timeout' : 'network' } };
  }

  const { status } = response;
  if (response.ok) return { result: { kind: 'accepted' }, status };

  const name = await readErrorName(response);
  if (status === 409 && name === 'invalid_idempotent_request') {
    // The key was already used; only the content (the balance) has changed since.
    return { result: { kind: 'accepted' }, status };
  }
  const notSent = status === 503 || (status >= 400 && status < 500 && name !== 'concurrent_idempotent_requests');
  return { result: { kind: notSent ? 'rejected' : 'unknown', reason: `http ${status} ${name}` }, status };
}

/**
 * Sends one e-mail through Resend. Until rudolpho-ai.de is verified there, Resend answers 403 for
 * the requested sender and the e-mail goes out from SENDER_EMAIL.
 * Provider failures are results, never exceptions. Only an error of `beforeFallback` is thrown.
 */
export async function sendEmail(
  input: EmailContent & {
    to: string;
    idempotencyKey: string;
    /** Default 'requested'; 'fallback' skips the first request. */
    firstSender?: EmailSender;
    /** Awaited after the 403, before the second request. */
    beforeFallback?: () => Promise<void>;
  }
): Promise<EmailResult> {
  // Read here, not at module scope: Workers fill the environment at runtime.
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const fallbackSender = process.env.SENDER_EMAIL?.trim();
  if (!apiKey) return { kind: 'rejected', reason: 'RESEND_API_KEY missing' };

  if (input.firstSender !== 'fallback') {
    const first = await postEmail(apiKey, REQUESTED_SENDER, input.idempotencyKey, input);
    if (first.status !== 403 || !fallbackSender || fallbackSender === REQUESTED_SENDER) return first.result;
    console.warn(
      `[email] sender ${REQUESTED_SENDER} rejected, using SENDER_EMAIL: verify rudolpho-ai.de at Resend`
    );
    await input.beforeFallback?.();
  } else if (!fallbackSender) {
    return { kind: 'rejected', reason: 'SENDER_EMAIL missing' };
  }

  const fallback = await postEmail(apiKey, fallbackSender, `${input.idempotencyKey}:fallback`, input);
  return fallback.result;
}
