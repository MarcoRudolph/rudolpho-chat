import { NextResponse } from 'next/server';
import { calculateMessageCostMicros } from '@/lib/billing/openaiCost';
import {
  PERSONA_PROMPT_MAX_CHARS,
  personaUsageKey,
  reservePersonaGeneration,
} from '@/lib/billing/personaGenerationQuota';
import { recordUsageDebit } from '@/lib/billing/service';
import { requireAuthenticatedUser } from '@/lib/security/requestAuth';

export const runtime = 'nodejs';

const MODEL = 'gpt-3.5-turbo';

type OpenAiUsage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };

/**
 * POST /api/generate-persona
 * Review #7: requires an authenticated user, bounds the prompt, enforces a durable
 * per-user daily quota + credit check BEFORE calling OpenAI, and debits actual cost after.
 */
export async function POST(request: Request) {
  const auth = await requireAuthenticatedUser(request);
  if (auth.response) return auth.response;
  const userId = auth.userId;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const rawPrompt = (body as { prompt?: unknown } | null)?.prompt ?? 'random';
  if (typeof rawPrompt !== 'string') {
    return NextResponse.json({ error: 'prompt must be a string' }, { status: 400 });
  }
  const userPrompt = rawPrompt.trim() || 'random';
  if (userPrompt.length > PERSONA_PROMPT_MAX_CHARS) {
    return NextResponse.json(
      { error: `Prompt too long (max ${PERSONA_PROMPT_MAX_CHARS} characters)` },
      { status: 400 }
    );
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return NextResponse.json({ error: 'Missing OpenAI API key' }, { status: 500 });
  }

  let reservation;
  try {
    reservation = await reservePersonaGeneration(userId);
  } catch (error) {
    console.error('Persona quota check failed:', error);
    return NextResponse.json({ error: 'Failed to generate persona' }, { status: 500 });
  }
  if (!reservation.ok) {
    if (reservation.reason === 'rate_limited') {
      return NextResponse.json(
        {
          error: 'Persona generation limit reached',
          message: `Your plan allows ${reservation.limit} persona generations per 24 hours.`,
        },
        { status: 429 }
      );
    }
    return NextResponse.json(
      {
        error: 'Insufficient credits',
        remainingCredits: reservation.remainingCredits,
        requiredCredits: reservation.requiredCredits,
      },
      { status: 402 }
    );
  }

  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const addUsage = (u: OpenAiUsage | undefined) => {
    usage.promptTokens += u?.prompt_tokens ?? 0;
    usage.completionTokens += u?.completion_tokens ?? 0;
    usage.totalTokens += u?.total_tokens ?? 0;
  };
  const debitUsage = async () => {
    if (usage.totalTokens === 0) return;
    try {
      await recordUsageDebit({
        userId,
        platformMessageId: personaUsageKey(reservation.reservationId),
        model: MODEL,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        apiCostMicros: calculateMessageCostMicros(usage),
        metadata: { source: 'generate-persona' },
      });
    } catch (error) {
      console.error('Persona usage debit failed:', error);
    }
  };

  // Content safety check for non-random prompts
  if (userPrompt !== 'random') {
    try {
      const safetyCheckRes = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: MODEL,
          messages: [
            {
              role: 'system',
              content: 'You are a content safety checker. Analyze the user prompt for harmful content and respond with exactly one word: "safe", "sexual", "violent", "illegal", "hate", or "inappropriate". Only respond with the single word, nothing else.'
            },
            {
              role: 'user',
              content: `Check this prompt for harmful content: ${JSON.stringify(userPrompt)}`
            }
          ],
          max_tokens: 10,
          temperature: 0.1,
        }),
      });

      const safetyData = await safetyCheckRes.json();
      addUsage(safetyData.usage);
      const safetyResult = safetyData.choices?.[0]?.message?.content?.trim().toLowerCase();

      if (safetyResult && safetyResult !== 'safe') {
        await debitUsage();
        return NextResponse.json({ 
          error: 'Content safety check failed', 
          safetyIssue: safetyResult,
          message: `Your prompt contains ${safetyResult} content. Please modify your request to be appropriate.`
        }, { status: 400 });
      }
    } catch (error) {
      console.error('Safety check error:', error);
      // Continue with generation if safety check fails
    }
  }

  // Use the exact same structure that gets saved (Personality type)
  const structureJson = JSON.stringify({
    "name": "",
    "description": "",
    "childhoodExperiences": {
      "personalDevelopment": [],
      "sexuality": [],
      "generalExperiences": [],
      "socialEnvironmentFriendships": [],
      "educationLearning": [],
      "familyRelationships": []
    },
    "emotionalTriggers": [],
    "characterTraits": [],
    "positiveTraits": {
      "socialCommunicative": [],
      "professionalCognitive": [],
      "personalIntrinsic": []
    },
    "negativeTraits": [],
    "areasOfInterest": [],
    "communicationStyle": {
      "tone": "",
      "wordChoice": "",
      "responsePatterns": "",
      "humor": {
        "humorEnabled": false,
        "humorTypes": [],
        "humorIntensity": "",
        "humorExclusionTopics": []
      }
    },
    "delayMin": 5,
    "delayMax": 10
  });

  const basePrompt = `Fill out the following JSON structure with a realistic, detailed persona for a social media dashboard app. Use English for all fields. Only return a valid JSON object, matching the structure exactly. Do not add or remove fields.

${userPrompt === 'random' ? 'Create a completely random, unique persona with diverse characteristics.' : `Create a persona based on this description: "${userPrompt}"`}

For characterTraits, areasOfInterest, and other arrays, provide 3-5 realistic items.
For emotionalTriggers, provide 3-5 specific situations or topics that would trigger emotional responses (positive or negative) for this persona.
For communicationStyle.tone, wordChoice, and responsePatterns, provide descriptive text about how the persona communicates.
For childhoodExperiences sections, provide 2-3 relevant experiences for each category:
- personalDevelopment: experiences that shaped their personal growth
- sexuality: experiences related to their understanding of relationships and identity
- generalExperiences: significant life events from childhood
- socialEnvironmentFriendships: experiences with friends and social situations
- educationLearning: experiences in school or learning environments
- familyRelationships: experiences with family members
For communicationStyle.humor:
- Set humorEnabled to true if the persona uses humor in communication
- For humorTypes, provide 2-3 types like "witty", "sarcastic", "playful", "dry", "self-deprecating"
- For humorIntensity, use "light", "moderate", or "high"
- For humorExclusionTopics, list 2-3 topics they avoid joking about

Structure:
${structureJson}`;

  try {
    const openaiRes = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: 'You are a helpful assistant.' },
          { role: 'user', content: basePrompt },
        ],
        max_tokens: 1200,
        temperature: 0.8,
      }),
    });
    const openaiData = await openaiRes.json();
    addUsage(openaiData.usage);
    const content = openaiData.choices?.[0]?.message?.content;
    if (!content) throw new Error('No content from OpenAI');
    // Try to parse the JSON from the response
    let persona;
    try {
      persona = JSON.parse(content);
    } catch {
      // Try to extract JSON from code block if present
      const match = content.match(/```json([\s\S]*?)```/);
      if (match) {
        persona = JSON.parse(match[1]);
      } else {
        throw new Error('Could not parse persona JSON');
      }
    }
    await debitUsage();
    return NextResponse.json({ persona });
  } catch {
    await debitUsage();
    return NextResponse.json({ error: 'Failed to generate persona' }, { status: 500 });
  }
} 

