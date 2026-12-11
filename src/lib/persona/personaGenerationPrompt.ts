import type { GeneratedPersona } from './generatedPersona';

/** The empty structure the model fills in. Must stay in sync with `generatedPersonaSchema`. */
export const PERSONA_STRUCTURE: GeneratedPersona = {
  name: '',
  description: '',
  childhoodExperiences: {
    personalDevelopment: [],
    sexuality: [],
    generalExperiences: [],
    socialEnvironmentFriendships: [],
    educationLearning: [],
    familyRelationships: [],
  },
  emotionalTriggers: [],
  characterTraits: [],
  positiveTraits: {
    socialCommunicative: [],
    professionalCognitive: [],
    personalIntrinsic: [],
  },
  negativeTraits: [],
  areasOfInterest: [],
  communicationStyle: {
    tone: '',
    wordChoice: '',
    responsePatterns: '',
    humor: {
      humorEnabled: false,
      humorTypes: [],
      humorIntensity: '',
      humorExclusionTopics: [],
    },
  },
  delayMin: 5,
  delayMax: 10,
};

/**
 * Prompt for the persona generator. The persona JSON is injected into the system prompt
 * of every DM reply, so the rules ask for a compact profile: only what shapes how the
 * persona writes, as short phrases.
 */
export function buildPersonaGenerationPrompt(userPrompt: string): string {
  const subject =
    userPrompt === 'random'
      ? 'Create a completely random, unique persona with diverse characteristics.'
      : `Create a persona based on this description: ${JSON.stringify(userPrompt)}`;

  return `Fill out the following JSON structure with a realistic persona for a social media account that answers direct messages. Use English for all fields. Return only one valid JSON object that matches the structure exactly. Do not add, rename or remove fields.

${subject}

Keep the persona compact. It is read before every single reply, so include only details that shape how this persona writes messages, and leave out filler and explanations.
- The whole JSON must stay under 1,800 characters.
- name: a realistic full name.
- description: one or two sentences, at most 200 characters.
- Every list item is a short phrase of at most 8 words, never a full sentence.
- emotionalTriggers, characterTraits, negativeTraits, areasOfInterest: 2-3 items each.
- positiveTraits.socialCommunicative, professionalCognitive, personalIntrinsic: 2 items each.
- childhoodExperiences (personalDevelopment, sexuality, generalExperiences, socialEnvironmentFriendships, educationLearning, familyRelationships): 1-2 items each. sexuality means their understanding of relationships and identity.
- communicationStyle.tone, wordChoice, responsePatterns: one short sentence each, at most 100 characters.
- communicationStyle.humor: humorEnabled true or false; humorTypes 1-2 of "witty", "sarcastic", "playful", "dry", "self-deprecating"; humorIntensity "light", "moderate" or "high"; humorExclusionTopics 1-2 topics.
- delayMin and delayMax: keep 5 and 10.

Structure:
${JSON.stringify(PERSONA_STRUCTURE)}`;
}
