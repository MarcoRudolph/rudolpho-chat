export type BillingPlan = 'free' | 'pro' | 'max' | 'enterprise';

export type BillingPlanConfig = {
  monthlyPriceEurCents: number;
  monthlyApiBudgetEurCents: number;
  monthlyCredits: number;
  estimatedMinCreditsToSend: number;
};

const CREDIT_MICROS = 1_000; // 0.001 EUR
const EUR_CENT_MICROS = 10_000; // 0.01 EUR

export const BILLING_PLAN_CONFIG: Record<BillingPlan, BillingPlanConfig> = {
  free: {
    monthlyPriceEurCents: 0,
    monthlyApiBudgetEurCents: 0,
    monthlyCredits: 300,
    estimatedMinCreditsToSend: 10,
  },
  pro: {
    monthlyPriceEurCents: 1_000,
    monthlyApiBudgetEurCents: 500,
    monthlyCredits: 5_000,
    estimatedMinCreditsToSend: 30,
  },
  max: {
    monthlyPriceEurCents: 20_000,
    monthlyApiBudgetEurCents: 12_000,
    monthlyCredits: 120_000,
    estimatedMinCreditsToSend: 80,
  },
  enterprise: {
    monthlyPriceEurCents: 0,
    monthlyApiBudgetEurCents: 0,
    monthlyCredits: 250_000,
    estimatedMinCreditsToSend: 80,
  },
};

/**
 * Credits a typical reply costs on the default model. The pricing page advertises message counts
 * based on it, and openaiCost.test.ts checks it against the model's price. It is a constant because
 * the page runs in the browser, without the server's environment.
 */
export const TYPICAL_REPLY_CREDITS = 5;

export function estimatedMonthlyReplies(plan: BillingPlan): number {
  return Math.floor(BILLING_PLAN_CONFIG[plan].monthlyCredits / TYPICAL_REPLY_CREDITS);
}

export function normalizePlan(input: string | null | undefined): BillingPlan {
  if (input === 'pro' || input === 'max' || input === 'enterprise') {
    return input;
  }
  return 'free';
}

/** Max characters for persona DM replies (Instagram / future Telegram); enforced in the AI pipeline. */
export function getPersonaReplyMaxChars(plan: BillingPlan): number {
  switch (plan) {
    case 'free':
      return 100;
    case 'pro':
      return 250;
    case 'max':
    case 'enterprise':
      return 500;
    default:
      return 100;
  }
}

/**
 * Trims and truncates to maxChars, preferring a break at the last space before the limit.
 */
export function clampPersonaReplyText(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars < 1) {
    return text.trim().slice(0, 100);
  }
  const t = text.trim();
  if (t.length <= maxChars) {
    return t;
  }
  const slice = t.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace > Math.floor(maxChars * 0.65)) {
    return slice.slice(0, lastSpace).trimEnd();
  }
  return slice.trimEnd();
}

/** Upper bound for OpenAI max_tokens given a character cap (mixed EN/DE text). */
export function maxCompletionTokensForPersonaReply(maxChars: number): number {
  if (!Number.isFinite(maxChars) || maxChars < 1) {
    return 48;
  }
  return Math.min(900, Math.max(24, Math.ceil(maxChars * 0.55)));
}

export function creditsFromCostMicros(costMicros: number): number {
  if (!Number.isFinite(costMicros) || costMicros <= 0) return 0;
  return Math.ceil(costMicros / CREDIT_MICROS);
}

/** Credits charged for one AI usage: never free, even if the recorded cost is 0. */
export function creditsToDebit(costMicros: number): number {
  return Math.max(1, creditsFromCostMicros(costMicros));
}

export function microsFromCredits(credits: number): number {
  if (!Number.isFinite(credits) || credits <= 0) return 0;
  return Math.round(credits) * CREDIT_MICROS;
}

export function microsToEur(costMicros: number): number {
  return Math.round((costMicros / 1_000_000) * 1_000_000) / 1_000_000;
}

export function centsToMicros(cents: number): number {
  if (!Number.isFinite(cents)) return 0;
  return Math.round(cents) * EUR_CENT_MICROS;
}

export function canSendWithCredits(remainingCredits: number, requiredCredits: number): boolean {
  if (!Number.isFinite(remainingCredits) || !Number.isFinite(requiredCredits)) return false;
  return remainingCredits >= requiredCredits;
}
