import { reservePersonaGeneration } from '@/lib/billing/personaGenerationQuota';
import { recordUsageDebit } from '@/lib/billing/service';
import { handleGeneratePersona } from '@/lib/persona/generatePersonaHandler';
import { getOpenAiChatModel } from '@/lib/persona/openaiModel';
import { requireAuthenticatedUser } from '@/lib/security/requestAuth';

export const runtime = 'nodejs';

/**
 * POST /api/generate-persona
 * Review #7: requires an authenticated user, bounds the prompt, enforces a durable
 * per-user daily quota + credit check BEFORE calling OpenAI, and debits actual cost after.
 * The logic lives in handleGeneratePersona; this file only supplies the real dependencies.
 */
export async function POST(request: Request) {
  return handleGeneratePersona(request, {
    authenticate: requireAuthenticatedUser,
    reserve: reservePersonaGeneration,
    recordDebit: recordUsageDebit,
    fetch: (url, init) => fetch(url, init),
    apiKey: process.env.OPENAI_API_KEY,
    model: getOpenAiChatModel(),
    log: (event, details) => console.error(`[generate-persona] ${event}`, details),
  });
}
