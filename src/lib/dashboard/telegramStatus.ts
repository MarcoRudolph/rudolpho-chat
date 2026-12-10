export type TelegramStatus = 'loading' | 'error' | 'connected' | 'disconnected';
export type StatusFetcher = (
  url: string,
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

type SettledStatus = Exclude<TelegramStatus, 'loading'>;

/** Never rejects. */
export async function fetchTelegramStatus(
  fetcher: StatusFetcher,
  userId: string,
): Promise<SettledStatus> {
  try {
    const res = await fetcher(
      `/api/telegram/status?userId=${encodeURIComponent(userId)}`,
    );
    if (!res.ok) return 'error';
    const body = await res.json();
    const connected =
      body && typeof body === 'object'
        ? (body as { connected?: unknown }).connected
        : undefined;
    if (connected === true) return 'connected';
    if (connected === false) return 'disconnected';
    return 'error';
  } catch {
    return 'error';
  }
}

export function startTelegramStatusLoad(
  fetcher: StatusFetcher,
  userId: string,
  set: (s: SettledStatus) => void,
): () => void {
  let cancelled = false;
  void fetchTelegramStatus(fetcher, userId).then((s) => {
    if (!cancelled) set(s);
  });
  return () => {
    cancelled = true;
  };
}

export function canRequestTelegramCode(status: TelegramStatus): boolean {
  return status === 'disconnected';
}
