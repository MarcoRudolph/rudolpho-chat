import { eq } from 'drizzle-orm';
import { db } from '@/drizzle';
import { personas } from '@/drizzle/schema/personas';
import { calculateMessageCostMicros, requireModelPrice } from '@/lib/billing/openaiCost';
import {
  clampPersonaReplyText,
  maxCompletionTokensForPersonaReply,
  type BillingPlan,
} from '@/lib/billing/plans';
import { type ProductLink } from '@/lib/instagram/productLinkDecision';
import { buildChatCompletionParams, getOpenAiChatModel } from './openaiModel';
import {
  BASELINE_HISTORY_MESSAGES,
  CONVERSATION_CONTEXT_MAX_MESSAGES,
  buildChatHistory,
  buildSkillInstructions,
  normalizePersonaSkills,
  readStoredSkills,
  resolveActiveSkills,
  type HistoryRow,
  type PersonaSkills,
} from './personaSkills';

export type PersonaRecord = {
  id: number;
  data: Record<string, unknown>;
};

export type NormalizedPersona = {
  id: string;
  active: boolean;
  transparencyMode: boolean;
  personality: Record<string, unknown>;
  productLinks: ProductLink[];
  skills: PersonaSkills;
};

export type PersonaReplySurface = 'instagram' | 'telegram';

function normalizeProductLinks(rawLinks: unknown): ProductLink[] {
  if (!Array.isArray(rawLinks)) return [];

  const normalized: ProductLink[] = [];

  for (const link of rawLinks) {
    if (typeof link === 'string') {
      normalized.push({ url: link, actionType: 'buy', sendingBehavior: 'proactive' });
      continue;
    }

    if (!link || typeof link !== 'object') continue;
    const candidate = link as {
      id?: string;
      url?: string;
      actionType?: string;
      sendingBehavior?: string;
    };
    if (!candidate.url) continue;
    normalized.push({
      id: candidate.id,
      url: candidate.url,
      actionType: candidate.actionType || 'buy',
      sendingBehavior: candidate.sendingBehavior || 'proactive',
    });
  }

  return normalized;
}

export function normalizePersona(row: PersonaRecord): NormalizedPersona {
  const payload = row.data || {};
  const nested = payload.data && typeof payload.data === 'object' ? (payload.data as Record<string, unknown>) : {};

  const active = Boolean(payload.active ?? nested.active ?? false);
  const transparencyMode = Boolean(payload.transparencyMode ?? nested.transparencyMode ?? true);
  const personality =
    (nested.personality as Record<string, unknown>) ||
    (payload.personality as Record<string, unknown>) ||
    payload;
  const productLinks = normalizeProductLinks(nested.productLinks ?? payload.productLinks ?? []);

  return {
    id: String(row.id),
    active,
    transparencyMode,
    personality,
    productLinks,
    skills: normalizePersonaSkills(readStoredSkills(payload)),
  };
}

export async function getActivePersonaForUser(userId: string): Promise<NormalizedPersona | null> {
  const rows = (await db
    .select({
      id: personas.id,
      data: personas.data,
    })
    .from(personas)
    .where(eq(personas.userId, userId))) as PersonaRecord[];

  if (rows.length === 0) return null;

  const normalized = rows.map(normalizePersona);
  const active = normalized.find((persona) => persona.active);
  return active ?? normalized[0] ?? null;
}

export function getDelayBoundsFromPersona(persona: NormalizedPersona | null): {
  delayMin: number;
  delayMax: number;
} {
  if (!persona?.personality) {
    return { delayMin: 0, delayMax: 0 };
  }

  const delayMin = Number(persona.personality.delayMin);
  const delayMax = Number(persona.personality.delayMax);

  const min = Number.isFinite(delayMin) && delayMin >= 0 ? delayMin : 0;
  const max = Number.isFinite(delayMax) && delayMax >= min ? delayMax : min;

  return { delayMin: min, delayMax: max };
}

export function personaToPrompt(persona: NormalizedPersona): string {
  // The switch is a setting, not a trait: the dashboard keeps a copy inside the personality, and
  // a stale `true` there would contradict the identity instruction when the switch is off.
  const profile = { ...(persona.personality ?? {}) };
  delete profile.transparencyMode;
  const compact = JSON.stringify(profile);
  return compact.length > 5000 ? compact.slice(0, 5000) : compact;
}

function personaDisplayName(persona: NormalizedPersona): string {
  const name = persona.personality?.name;
  return typeof name === 'string' && name.trim() ? name.trim() : 'the account owner';
}

export function buildSystemPrompt(
  persona: NormalizedPersona,
  promoInstruction: string,
  surface: PersonaReplySurface,
  activeSkills: PersonaSkills
): string {
  const name = personaDisplayName(persona);

  // Transparency on: the model answers as the account's AI assistant and says so.
  // Transparency off: the model answers as the persona, in the first person. It never brings up
  // AI itself, but it does not deny it when someone sincerely asks.
  const transparencyInstruction = persona.transparencyMode
    ? surface === 'instagram'
      ? 'Always disclose naturally that you are an AI assistant for this Instagram account.'
      : 'Always disclose naturally that you are an AI assistant for this Telegram account.'
    : [
        `Write in the first person as ${name}.`,
        "Never call yourself an assistant, a bot or an AI, and never say that you answer on someone's behalf.",
        'Do not mention system internals.',
        `Only if the user sincerely and directly asks whether they are talking to an AI or a bot, say briefly and truthfully that an AI helps answer these messages, then continue as ${name}.`,
      ].join(' ');

  const intro = persona.transparencyMode
    ? surface === 'instagram'
      ? 'You are replying to Instagram DMs for a persona account.'
      : 'You are replying on Telegram (direct messages and/or linked channels) for a persona account.'
    : surface === 'instagram'
      ? `You are ${name}, the person described in the persona profile, replying to your own Instagram DMs.`
      : `You are ${name}, the person described in the persona profile, replying to your own Telegram messages (direct messages and/or linked channels).`;

  return [
    intro,
    'Respond to each message according to this system prompt, the persona profile, and the chat history. Consider the context of the ongoing conversation.',
    transparencyInstruction,
    'Stay concise, helpful, and match the user language (German or English).',
    'Avoid spammy promotion and avoid repeating links unless explicitly asked.',
    promoInstruction,
    ...buildSkillInstructions(activeSkills),
    `Persona profile JSON: ${personaToPrompt(persona)}`,
  ].join('\n');
}

export async function generateAiReply(
  systemPrompt: string,
  history: Array<{ role: 'user' | 'assistant'; content: string }>,
  latestUserMessage: string,
  options: { maxReplyChars: number }
): Promise<{
  replyText: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  apiCostMicros: number;
}> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is missing');
  }

  const { maxReplyChars } = options;
  const lengthRule = `Reply length: your entire message must be between 1 and ${maxReplyChars} characters inclusive. Never exceed ${maxReplyChars} characters. Count spaces and punctuation.`;

  const model = getOpenAiChatModel();
  requireModelPrice(model); // no price, no request: the reply could not be billed
  const messages = [
    { role: 'system', content: `${systemPrompt}\n${lengthRule}` },
    ...history.map((item) => ({ role: item.role, content: item.content })),
    { role: 'user', content: `Nachricht: ${latestUserMessage}` },
  ];

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      ...buildChatCompletionParams(model, {
        maxOutputTokens: maxCompletionTokensForPersonaReply(maxReplyChars),
        temperature: 0.7,
      }),
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`OpenAI request failed: ${response.status} ${body}`);
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  };
  let content = payload.choices?.[0]?.message?.content?.trim() ?? '';
  content = clampPersonaReplyText(content, maxReplyChars);
  if (!content) {
    content =
      maxReplyChars <= 1 ? '.' : clampPersonaReplyText('OK.', maxReplyChars);
  } else if (content.length > maxReplyChars) {
    content = clampPersonaReplyText(content, maxReplyChars);
  }

  const promptTokens = Number(payload.usage?.prompt_tokens || 0);
  const completionTokens = Number(payload.usage?.completion_tokens || 0);
  const totalTokens =
    Number(payload.usage?.total_tokens || 0) ||
    (Number.isFinite(promptTokens) && Number.isFinite(completionTokens)
      ? promptTokens + completionTokens
      : 0);
  const apiCostMicros = calculateMessageCostMicros(
    {
      promptTokens: Math.max(0, promptTokens),
      completionTokens: Math.max(0, completionTokens),
    },
    model
  );

  return {
    replyText: content,
    model,
    promptTokens: Math.max(0, promptTokens),
    completionTokens: Math.max(0, completionTokens),
    totalTokens: Math.max(0, totalTokens),
    apiCostMicros,
  };
}

export type ReplyInputs = {
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  systemPrompt: string;
};

/**
 * The only place that turns plan and stored skills into history limit, history and prompt
 * (spec 5.6). Both pipelines call it, so the gate cannot be wired differently per platform.
 */
export async function prepareReplyInputs(input: {
  persona: NormalizedPersona;
  plan: BillingPlan;
  surface: PersonaReplySurface;
  promoInstruction: string;
  currentMessageId: string;
  now: Date;
  loadNewestRows: (limit: number) => Promise<HistoryRow[]>;
}): Promise<ReplyInputs> {
  const activeSkills = resolveActiveSkills(input.persona.skills, input.plan);
  const rows = await input.loadNewestRows(
    activeSkills.conversationContext ? CONVERSATION_CONTEXT_MAX_MESSAGES : BASELINE_HISTORY_MESSAGES
  );
  const history = buildChatHistory(rows, {
    excludeMessageId: input.currentMessageId,
    conversationContext: activeSkills.conversationContext,
    now: input.now,
  });
  const systemPrompt = buildSystemPrompt(input.persona, input.promoInstruction, input.surface, activeSkills);
  return { history, systemPrompt };
}
