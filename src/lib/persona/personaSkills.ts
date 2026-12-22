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
