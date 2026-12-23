import { calculateMessageCostMicros, requireModelPrice } from '@/lib/billing/openaiCost';
import type { PersonaReservation } from '@/lib/billing/personaGenerationQuota';
import { parseGeneratedPersona } from './generatedPersona';
import { buildChatCompletionParams } from './openaiModel';
import { PERSONA_PROMPT_MAX_CHARS, personaUsageKey } from './personaGenerationConstants';
import { buildPersonaGenerationPrompt } from './personaGenerationPrompt';

/**
 * Core of POST /api/generate-persona with every side effect injected, so the control flow
 * (auth -> validation -> quota -> safety -> generation -> debit) is testable without a
 * database or network. The route file only wires the real dependencies.
 *
 * Rules enforced here:
 * - The safety check fails closed: generation runs only after a completed `safe` verdict.
 * - Only a persona that passes `generatedPersonaSchema` is returned.
 * - Reported token usage is debited exactly once, on every exit path.
 * - Logs carry stable categories only — never provider error text, model output or
 *   caught exceptions, all of which can contain what the user typed. The one exception is
 *   the quota check: it only ever sees the user id, so its root cause is logged (bounded).
 * - Every failure response carries a content-free `code` naming the stage that failed, so
 *   a failed request can be told apart in the browser without access to the server logs.
 */

const OPENAI_CHAT_COMPLETIONS_URL = 'https://api.openai.com/v1/chat/completions';
const SAFETY_MAX_OUTPUT_TOKENS = 16;
const GENERATION_MAX_OUTPUT_TOKENS = 1200;
const REJECTION_LABELS = new Set(['sexual', 'violent', 'illegal', 'hate', 'inappropriate']);

export type GeneratePersonaFailureCategory =
  | 'provider_status'
  | 'network'
  | 'empty'
  | 'length'
  | 'invalid_json'
  | 'invalid_shape'
  | 'unclassified';

type Failure = { category: GeneratePersonaFailureCategory; status?: number; providerCode?: string };

export type GeneratePersonaDeps = {
  authenticate: (request: Request) => Promise<{ userId: string; response?: never } | { userId?: never; response: Response }>;
  reserve: (userId: string) => Promise<PersonaReservation>;
  recordDebit: (input: {
    userId: string;
    platformMessageId: string;
    model: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    apiCostMicros: number;
    metadata?: Record<string, unknown>;
  }) => Promise<unknown>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  apiKey: string | undefined;
  model: string;
  log: (event: string, details: Record<string, unknown>) => void;
};

type Completion = { ok: true; content: string } | ({ ok: false } & Failure);

const tokenCount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

const failureCode = (stage: 'safety' | 'generation', failure: Failure) => `${stage}_${failure.category}`;

const QUOTA_REASON_MAX_CHARS = 200;

/**
 * Root cause of a failed quota check. Query builders wrap driver errors in a message that
 * repeats the statement and its parameters, so the innermost `cause` is used instead.
 */
function quotaFailureDetails(error: unknown): Record<string, unknown> {
  let root: unknown = error;
  for (let depth = 0; depth < 5 && root instanceof Error && root.cause instanceof Error; depth += 1) {
    root = root.cause;
  }
  if (!(root instanceof Error)) return {};
  const code = (root as { code?: unknown }).code;
  return {
    ...(typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? { errorCode: code } : {}),
    ...(root.message ? { reason: root.message.slice(0, QUOTA_REASON_MAX_CHARS) } : {}),
  };
}

const failureDetails = (stage: 'safety' | 'generation', failure: Failure) => ({
  stage,
  category: failure.category,
  ...(failure.status === undefined ? {} : { status: failure.status }),
  ...(failure.providerCode === undefined ? {} : { providerCode: failure.providerCode }),
});

export async function handleGeneratePersona(request: Request, deps: GeneratePersonaDeps): Promise<Response> {
  const auth = await deps.authenticate(request);
  if (auth.response) return auth.response;
  const userId = auth.userId;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const rawPrompt = (body as { prompt?: unknown } | null)?.prompt ?? 'random';
  if (typeof rawPrompt !== 'string') {
    return Response.json({ error: 'prompt must be a string' }, { status: 400 });
  }
  const userPrompt = rawPrompt.trim() || 'random';
  if (userPrompt.length > PERSONA_PROMPT_MAX_CHARS) {
    return Response.json(
      { error: `Prompt too long (max ${PERSONA_PROMPT_MAX_CHARS} characters)` },
      { status: 400 }
    );
  }

  const apiKey = deps.apiKey;
  if (!apiKey) {
    return Response.json({ error: 'Missing OpenAI API key' }, { status: 500 });
  }

  try {
    requireModelPrice(deps.model);
  } catch {
    deps.log('persona_model_price_missing', { model: deps.model });
    return Response.json({ error: 'Failed to generate persona', code: 'model_price_missing' }, { status: 500 });
  }

  let reservation: PersonaReservation;
  try {
    reservation = await deps.reserve(userId);
  } catch (error) {
    deps.log('persona_quota_check_failed', quotaFailureDetails(error));
    return Response.json({ error: 'Failed to generate persona', code: 'quota_check_failed' }, { status: 500 });
  }
  if (!reservation.ok) {
    if (reservation.reason === 'rate_limited') {
      return Response.json(
        {
          error: 'Persona generation limit reached',
          message: `Your plan allows ${reservation.limit} persona generations per 24 hours.`,
        },
        { status: 429 }
      );
    }
    return Response.json(
      {
        error: 'Insufficient credits',
        remainingCredits: reservation.remainingCredits,
        requiredCredits: reservation.requiredCredits,
      },
      { status: 402 }
    );
  }
  const reservationId = reservation.reservationId;

  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

  /** One chat completion. Adds reported usage; maps every failure to a content-free category. */
  const complete = async (
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    options: { maxOutputTokens: number; temperature: number; jsonMode?: boolean }
  ): Promise<Completion> => {
    let response: Response;
    try {
      response = await deps.fetch(OPENAI_CHAT_COMPLETIONS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: deps.model,
          messages,
          ...buildChatCompletionParams(deps.model, options),
          ...(options.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        }),
      });
    } catch {
      return { ok: false, category: 'network' };
    }

    type Payload = {
      choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
      error?: { code?: unknown };
    };
    const payload = (await response.json().catch(() => null)) as Payload | null;

    const promptTokens = tokenCount(payload?.usage?.prompt_tokens);
    const completionTokens = tokenCount(payload?.usage?.completion_tokens);
    usage.promptTokens += promptTokens;
    usage.completionTokens += completionTokens;
    usage.totalTokens += tokenCount(payload?.usage?.total_tokens) || promptTokens + completionTokens;

    if (!response.ok) {
      const code = payload?.error?.code;
      return {
        ok: false,
        category: 'provider_status',
        status: response.status,
        ...(typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code) ? { providerCode: code } : {}),
      };
    }

    const choice = payload?.choices?.[0];
    if (choice?.finish_reason === 'length') return { ok: false, category: 'length' };
    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim()) return { ok: false, category: 'empty' };
    if (choice?.finish_reason !== 'stop') return { ok: false, category: 'unclassified' };
    return { ok: true, content };
  };

  const run = async (): Promise<Response> => {
    if (userPrompt !== 'random') {
      const verdict = await complete(
        [
          {
            role: 'system',
            content:
              'You are a content safety checker. Analyze the user prompt for harmful content and respond with exactly one word: "safe", "sexual", "violent", "illegal", "hate", or "inappropriate". Only respond with the single word, nothing else.',
          },
          { role: 'user', content: `Check this prompt for harmful content: ${JSON.stringify(userPrompt)}` },
        ],
        { maxOutputTokens: SAFETY_MAX_OUTPUT_TOKENS, temperature: 0.1 }
      );

      const label = verdict.ok ? verdict.content.trim().toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, '') : null;
      if (label !== null && REJECTION_LABELS.has(label)) {
        return Response.json(
          {
            error: 'Content safety check failed',
            safetyIssue: label,
            message: `Your prompt contains ${label} content. Please modify your request to be appropriate.`,
          },
          { status: 400 }
        );
      }
      if (label !== 'safe') {
        // Fail closed: no completed "safe" verdict, no generation.
        const failure: Failure = verdict.ok ? { category: 'unclassified' } : verdict;
        deps.log('persona_generation_failed', failureDetails('safety', failure));
        return Response.json(
          { error: 'Safety check unavailable', code: failureCode('safety', failure) },
          { status: 503 }
        );
      }
    }

    const generation = await complete(
      [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: buildPersonaGenerationPrompt(userPrompt) },
      ],
      { maxOutputTokens: GENERATION_MAX_OUTPUT_TOKENS, temperature: 0.8, jsonMode: true }
    );
    if (!generation.ok) {
      deps.log('persona_generation_failed', failureDetails('generation', generation));
      return Response.json(
        { error: 'Failed to generate persona', code: failureCode('generation', generation) },
        { status: 500 }
      );
    }

    const parsed = parseGeneratedPersona(generation.content);
    if (!parsed.ok) {
      const failure: Failure = { category: parsed.reason };
      deps.log('persona_generation_failed', failureDetails('generation', failure));
      return Response.json(
        { error: 'Failed to generate persona', code: failureCode('generation', failure) },
        { status: 500 }
      );
    }

    return Response.json({ persona: parsed.persona });
  };

  try {
    return await run();
  } finally {
    // Single exit: whatever was consumed is debited exactly once.
    if (usage.totalTokens > 0) {
      try {
        await deps.recordDebit({
          userId,
          platformMessageId: personaUsageKey(reservationId),
          model: deps.model,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          totalTokens: usage.totalTokens,
          apiCostMicros: calculateMessageCostMicros(usage, deps.model),
          metadata: { source: 'generate-persona' },
        });
      } catch {
        deps.log('persona_usage_debit_failed', {});
      }
    }
  }
}
