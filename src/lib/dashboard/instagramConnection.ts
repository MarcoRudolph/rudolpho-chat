export const LEGACY_INSTAGRAM_KEY = 'instagramConnected';

export function instagramStorageKey(userId: string): string {
  return `instagramConnected:${userId}`;
}

export function resolveInstagramConnection(input: {
  param: string | null;
  stored: string | null;
  legacy: string | null;
}): {
  connected: boolean;
  store: 'true' | 'remove' | 'keep';
  consumeParams: boolean;
  removeLegacy: boolean;
} {
  const removeLegacy = input.legacy !== null;
  if (input.param === 'true') {
    return { connected: true, store: 'true', consumeParams: true, removeLegacy };
  }
  if (input.param === 'false') {
    return { connected: false, store: 'remove', consumeParams: true, removeLegacy };
  }
  const adoptLegacy = input.stored === null && input.legacy === 'true';
  return {
    connected: input.stored === 'true' || adoptLegacy,
    store: adoptLegacy ? 'true' : 'keep',
    consumeParams: false,
    removeLegacy,
  };
}
