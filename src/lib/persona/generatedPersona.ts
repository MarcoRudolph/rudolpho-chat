import { z } from 'zod';

/**
 * Shape of an AI-generated persona. This is exactly the nested structure the dashboard
 * renders (it calls `.map` on every list), so a response is only handed to the client
 * after it passed this schema. Unknown keys are stripped.
 */
const stringList = z.array(z.string());

export const generatedPersonaSchema = z.object({
  name: z.string().trim().min(1),
  description: z.string(),
  childhoodExperiences: z.object({
    personalDevelopment: stringList,
    sexuality: stringList,
    generalExperiences: stringList,
    socialEnvironmentFriendships: stringList,
    educationLearning: stringList,
    familyRelationships: stringList,
  }),
  emotionalTriggers: stringList,
  characterTraits: stringList,
  positiveTraits: z.object({
    socialCommunicative: stringList,
    professionalCognitive: stringList,
    personalIntrinsic: stringList,
  }),
  negativeTraits: stringList,
  areasOfInterest: stringList,
  communicationStyle: z.object({
    tone: z.string(),
    wordChoice: z.string(),
    responsePatterns: z.string(),
    humor: z.object({
      humorEnabled: z.boolean(),
      humorTypes: stringList,
      humorIntensity: z.string(),
      humorExclusionTopics: stringList,
    }),
  }),
  delayMin: z.number(),
  delayMax: z.number(),
});

export type GeneratedPersona = z.infer<typeof generatedPersonaSchema>;

export type ParsedGeneratedPersona =
  | { ok: true; persona: GeneratedPersona }
  | { ok: false; reason: 'invalid_json' | 'invalid_shape' };

/**
 * Parses model output (raw JSON, or JSON inside a fenced code block) and validates it.
 * Never throws and never returns any of the content on failure: JSON.parse error
 * messages quote their input, so they must not leave this function.
 */
export function parseGeneratedPersona(content: unknown): ParsedGeneratedPersona {
  if (typeof content !== 'string' || !content.trim()) {
    return { ok: false, reason: 'invalid_json' };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    const fenced = content.match(/```(?:json)?([\s\S]*?)```/)?.[1];
    if (!fenced) return { ok: false, reason: 'invalid_json' };
    try {
      raw = JSON.parse(fenced);
    } catch {
      return { ok: false, reason: 'invalid_json' };
    }
  }

  const result = generatedPersonaSchema.safeParse(raw);
  return result.success ? { ok: true, persona: result.data } : { ok: false, reason: 'invalid_shape' };
}

type GeneratedPersonaInput =
  | (Partial<Omit<GeneratedPersona, 'communicationStyle'>> & {
      systemPrompt?: string;
      transparencyMode?: boolean;
      communicationStyle?: Partial<GeneratedPersona['communicationStyle']>;
    })
  | null
  | undefined;

/**
 * Maps a generated persona to the personality object the dashboard edits and stores,
 * filling defaults for anything missing.
 */
export function mapGeneratedPersonaToPersonality(aiPersona: GeneratedPersonaInput) {
  return {
    name: aiPersona?.name || '',
    description: aiPersona?.description || '',
    systemPrompt: aiPersona?.systemPrompt || '',
    childhoodExperiences: (aiPersona?.childhoodExperiences || {
      personalDevelopment: [],
      sexuality: [],
      generalExperiences: [],
      socialEnvironmentFriendships: [],
      educationLearning: [],
      familyRelationships: [],
    }) as { [key: string]: string[] },
    emotionalTriggers: aiPersona?.emotionalTriggers || [],
    characterTraits: aiPersona?.characterTraits || [],
    positiveTraits: aiPersona?.positiveTraits || {
      socialCommunicative: [],
      professionalCognitive: [],
      personalIntrinsic: [],
    },
    negativeTraits: aiPersona?.negativeTraits || [],
    areasOfInterest: aiPersona?.areasOfInterest || [],
    communicationStyle: {
      tone: aiPersona?.communicationStyle?.tone || '',
      wordChoice: aiPersona?.communicationStyle?.wordChoice || '',
      responsePatterns: aiPersona?.communicationStyle?.responsePatterns || '',
      humor: aiPersona?.communicationStyle?.humor || {
        humorEnabled: false,
        humorTypes: [],
        humorIntensity: '',
        humorExclusionTopics: [],
      },
    },
    delayMin: aiPersona?.delayMin || 5,
    delayMax: aiPersona?.delayMax || 10,
    transparencyMode: aiPersona?.transparencyMode ?? true,
  };
}

/**
 * Acceptance limits for generated personas. The whole persona JSON is sent with every DM
 * reply and cut at 5,000 characters (`personaToPrompt`), so "it parses" is not enough.
 * Baseline before the compact prompt: 5,249-5,809 chars, 946-1,058 output tokens.
 */
export const PERSONA_COMPACTNESS_LIMITS = {
  targetChars: 1_800,
  medianChars: 2_000,
  maxChars: 2_400,
  medianOutputTokens: 600,
  maxOutputTokens: 750,
} as const;

export type CompactnessSample = { chars: number; outputTokens: number };

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[mid - 1] ?? upper) + upper) / 2;
}

/** `chars` is `JSON.stringify(persona).length` of a validated persona, per generation run. */
export function assessPersonaCompactness(samples: CompactnessSample[]) {
  const chars = samples.map((sample) => sample.chars);
  const tokens = samples.map((sample) => sample.outputTokens);
  const stats = {
    runs: samples.length,
    medianChars: median(chars),
    maxChars: Math.max(0, ...chars),
    medianOutputTokens: median(tokens),
    maxOutputTokens: Math.max(0, ...tokens),
  };

  const failures: string[] = [];
  if (samples.length === 0) failures.push('no samples');
  const limits = PERSONA_COMPACTNESS_LIMITS;
  if (stats.medianChars > limits.medianChars) failures.push(`median chars ${stats.medianChars} > ${limits.medianChars}`);
  if (stats.maxChars > limits.maxChars) failures.push(`max chars ${stats.maxChars} > ${limits.maxChars}`);
  if (stats.medianOutputTokens > limits.medianOutputTokens) {
    failures.push(`median output tokens ${stats.medianOutputTokens} > ${limits.medianOutputTokens}`);
  }
  if (stats.maxOutputTokens > limits.maxOutputTokens) {
    failures.push(`max output tokens ${stats.maxOutputTokens} > ${limits.maxOutputTokens}`);
  }

  return { pass: failures.length === 0, ...stats, failures };
}
