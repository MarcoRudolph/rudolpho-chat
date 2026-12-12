export type InstagramConnectionStatusRow = {
  status: string;
  accessToken: string | null;
  tokenExpiresAt: Date | null;
};

/**
 * A connection counts as connected only if the server holds a token it can still use.
 * A missing expiry is treated as unknown (not expired): older rows were stored without one.
 */
export function isInstagramConnectionUsable(row: InstagramConnectionStatusRow, now: Date): boolean {
  if (row.status !== 'connected') return false;
  if (!row.accessToken) return false;
  if (row.tokenExpiresAt && row.tokenExpiresAt.getTime() <= now.getTime()) return false;
  return true;
}
