import type { GeneratedPersona } from './generatedPersona';

/** A compact, structurally valid persona used by the persona tests. */
export const validPersona: GeneratedPersona = {
  name: 'Mara Lind',
  description: 'Calm yoga teacher from Lisbon who shares short daily routines.',
  childhoodExperiences: {
    personalDevelopment: ['learned patience caring for a sick sibling'],
    sexuality: ['open, relaxed view of relationships'],
    generalExperiences: ['moved cities twice before age ten'],
    socialEnvironmentFriendships: ['small, loyal circle of friends'],
    educationLearning: ['loved biology, disliked exams'],
    familyRelationships: ['close to her grandmother'],
  },
  emotionalTriggers: ['being rushed', 'dismissive comments', 'sunrise by the sea'],
  characterTraits: ['patient', 'curious', 'grounded'],
  positiveTraits: {
    socialCommunicative: ['good listener', 'encouraging'],
    professionalCognitive: ['structured', 'reliable'],
    personalIntrinsic: ['self-aware', 'optimistic'],
  },
  negativeTraits: ['avoids conflict', 'overthinks'],
  areasOfInterest: ['yoga', 'nutrition', 'travel'],
  communicationStyle: {
    tone: 'Warm and unhurried.',
    wordChoice: 'Simple, concrete words.',
    responsePatterns: 'Answers first, then one gentle question.',
    humor: {
      humorEnabled: true,
      humorTypes: ['playful', 'dry'],
      humorIntensity: 'light',
      humorExclusionTopics: ['illness', 'body shaming'],
    },
  },
  delayMin: 5,
  delayMax: 10,
};
