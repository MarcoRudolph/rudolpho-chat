import { type BillingPlan } from '@/lib/billing/plans';

/** The persona skills, in the order of the checkboxes and of the prompt blocks. */
export const PERSONA_SKILL_KEYS = ['humanize', 'conversationContext', 'knowledgeAnswer'] as const;

export type PersonaSkillKey = (typeof PERSONA_SKILL_KEYS)[number];

export type PersonaSkills = Record<PersonaSkillKey, boolean>;

/**
 * Reads the stored skill choice of a persona. A skill is off only when its
 * stored value is exactly `false`; a missing `skills` key, a missing skill or
 * any other value means on.
 *
 * "On" as the default is a product decision (Marco, 2026-12-22, spec D2), not
 * an oversight: a persona that never saved a choice gets all three skills.
 */
export function normalizePersonaSkills(raw: unknown): PersonaSkills {
  const source: Record<string, unknown> =
    typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};

  return {
    humanize: source.humanize !== false,
    conversationContext: source.conversationContext !== false,
    knowledgeAnswer: source.knowledgeAnswer !== false,
  };
}

/** Skills apply on paid plans only: on `free` every skill is off, whatever is stored. */
export function resolveActiveSkills(stored: PersonaSkills, plan: BillingPlan): PersonaSkills {
  if (plan === 'free') {
    return { humanize: false, conversationContext: false, knowledgeAnswer: false };
  }
  return stored;
}

/** Location rule (spec 5.2): skills are read next to `personality`. Returns the raw stored value. */
export function readStoredSkills(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) {
    return undefined;
  }
  const payload = data as Record<string, unknown>;
  // A legacy nested row keeps `personality` in `data.data`. Its `skills` are read there, and a
  // top-level `skills` next to it is ignored: no fallback to the top level.
  if (payload.data && typeof payload.data === 'object') {
    return (payload.data as Record<string, unknown>).skills;
  }
  return payload.skills;
}

/** Edit rule (spec 5.9): an edit that carries no `skills` keeps the stored choice. */
export function keepStoredSkills(incoming: Record<string, unknown>, stored: unknown): Record<string, unknown> {
  if (Object.prototype.hasOwnProperty.call(incoming, 'skills')) {
    return incoming;
  }
  const storedSkills = readStoredSkills(stored);
  if (storedSkills === undefined) {
    return incoming;
  }
  return { ...incoming, skills: storedSkills };
}

/** Save rule (spec 5.7): skills leave the form's personality and are sent next to it. */
export function splitPersonaSkills<T extends { skills?: unknown }>(
  personality: T
): { personality: Omit<T, 'skills'>; skills: PersonaSkills } {
  const { skills, ...rest } = personality;
  return { personality: rest, skills: normalizePersonaSkills(skills) };
}

/** History rule (spec 5.4): the rows every reply reads, whatever the skills are. */
export const BASELINE_HISTORY_MESSAGES = 20;
/** With `conversationContext`, rows sent within this many days are read as well. */
export const CONVERSATION_CONTEXT_DAYS = 14;
/** Rows looked at, at most, whatever is passed in. */
export const CONVERSATION_CONTEXT_MAX_MESSAGES = 100;
/** Budget of history text in characters. The baseline rows count against it but are never dropped. */
export const CONVERSATION_CONTEXT_MAX_CHARS = 12_000;

export type HistoryRow = {
  platformMessageId: string;
  direction: string;
  messageText: string | null;
  sentAt: Date;
};

/**
 * Builds the chat history for a reply from the rows of a thread, newest first.
 *
 * Without `conversationContext` the result is what the pipelines built before
 * the skill existed: the usable rows among the newest 20. With it, the walk
 * goes on past row 20 until a row is older than 14 days, the 100th row is
 * reached or the next usable row would exceed 12,000 characters. The newest
 * 20 rows are never dropped by the budget.
 */
export function buildChatHistory(
  rowsNewestFirst: HistoryRow[],
  options: { excludeMessageId: string; conversationContext: boolean; now: Date }
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const cutoff = options.now.getTime() - CONVERSATION_CONTEXT_DAYS * 24 * 60 * 60 * 1000;
  // Usable: sent to the model. Only usable rows count against the budget.
  const isUsable = (row: HistoryRow): row is HistoryRow & { messageText: string } =>
    row.platformMessageId !== options.excludeMessageId &&
    typeof row.messageText === 'string' &&
    row.messageText.trim().length > 0 &&
    (row.direction === 'incoming' || row.direction === 'outgoing');

  const kept: Array<HistoryRow & { messageText: string }> = [];
  let chars = 0;

  for (const [index, row] of rowsNewestFirst.slice(0, CONVERSATION_CONTEXT_MAX_MESSAGES).entries()) {
    if (index < BASELINE_HISTORY_MESSAGES) {
      // Today's 20 rows: every usable row is kept, whatever its length.
      if (isUsable(row)) {
        kept.push(row);
        chars += row.messageText.length;
      }
      continue;
    }
    // Beyond today's 20 rows: only with the skill, inside the window, inside the budget.
    if (!options.conversationContext) break;
    if (row.sentAt.getTime() < cutoff) break;
    if (!isUsable(row)) continue;
    // Stop at the first usable row that does not fit, so the history never has a gap.
    if (chars + row.messageText.length > CONVERSATION_CONTEXT_MAX_CHARS) break;
    kept.push(row);
    chars += row.messageText.length;
  }

  return kept.reverse().map((row) => ({
    role: row.direction === 'incoming' ? 'user' : 'assistant',
    content: row.messageText,
  }));
}
