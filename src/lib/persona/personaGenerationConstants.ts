/**
 * Client-safe constants for persona generation. Keep this file free of server-only
 * imports: the prompt form (a client component) and the API handler share it.
 */

/** Maximum prompt length in UTF-16 code units — the unit of both `maxLength` and `String.length`. */
export const PERSONA_PROMPT_MAX_CHARS = 500;

export function personaUsageKey(reservationId: string): string {
  return `persona:${reservationId}`;
}
