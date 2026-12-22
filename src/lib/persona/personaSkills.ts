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
