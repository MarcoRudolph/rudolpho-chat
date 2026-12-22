/**
 * Test helper: keeps the `personas` table in memory and answers the requests that supabase-js
 * sends through `globalThis.fetch`. Route tests use it instead of a database.
 *
 * Request shapes were read off supabase-js 2.55 while this helper ran:
 *   auth.getUser(token)                      GET   /auth/v1/user
 *   .select('data').eq().eq().single()       GET   /rest/v1/personas?select=data&id=eq.7&userId=eq.<uuid>
 *   .update({ data }).eq().eq().select().single()
 *                                            PATCH /rest/v1/personas?id=eq.7&userId=eq.<uuid>&select=*
 *   .select('*').eq().eq().limit(1).single() GET   /rest/v1/personas?select=*&id=eq.7&userId=eq.<uuid>&limit=1
 * `.single()` sends `Accept: application/vnd.pgrst.object+json`.
 *
 * supabase-js turns an error thrown by `fetch` into its own `error` result, so a route never sees
 * the throw. Every request this helper does not know is therefore also kept in `unexpectedRequests`.
 */

export type StoredPersonaRow = { id: number; userId: string; data: unknown };

type SeenRequest = { method: string; url: string };

const STUB_SUPABASE_URL = 'https://personas-test.example.com';
const STUB_ANON_KEY = 'test-anon-key';
const ENV_KEYS = ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'] as const;
const SINGLE_OBJECT_ACCEPT = 'application/vnd.pgrst.object+json';
const KNOWN_QUERY_KEYS = new Set(['select', 'id', 'userId', 'limit']);

function describeRequest(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) {
  const request = input instanceof Request ? input : null;
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers ?? request?.headers);
  return { url, method, headers, request };
}

async function readJsonBody(
  init: Parameters<typeof fetch>[1],
  request: Request | null
): Promise<Record<string, unknown>> {
  const raw = typeof init?.body === 'string' ? init.body : request ? await request.text() : '';
  const parsed: unknown = raw ? JSON.parse(raw) : {};
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('supabasePersonasStub: PATCH body is not a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** Reads `eq.<value>` of one filter. Any other operator is a request this helper does not know. */
function readEqFilter(params: URLSearchParams, key: string): string | undefined {
  const raw = params.get(key);
  if (raw === null) return undefined;
  if (!raw.startsWith('eq.')) {
    throw new Error(`supabasePersonasStub: unsupported filter ${key}=${raw}`);
  }
  return raw.slice('eq.'.length);
}

function pickColumns(row: StoredPersonaRow, select: string | null): Record<string, unknown> {
  if (select === null || select === '*') {
    return { ...row };
  }
  const source: Record<string, unknown> = { ...row };
  const picked: Record<string, unknown> = {};
  for (const column of select.split(',')) {
    const name = column.trim();
    if (!(name in source)) {
      throw new Error(`supabasePersonasStub: unknown column "${name}" in select`);
    }
    picked[name] = source[name];
  }
  return picked;
}

export function installSupabasePersonasStub(options: {
  userId: string;
  rows: StoredPersonaRow[];
  failRead?: boolean; // every read of personas answers 500
}): {
  rows: StoredPersonaRow[]; // the live in-memory table
  requests: SeenRequest[]; // every request to /rest/v1/personas, in order
  unexpectedRequests: SeenRequest[]; // every request the helper refused; must stay empty
  restore: () => void; // puts fetch and the environment back
} {
  const rows = options.rows;
  const requests: SeenRequest[] = [];
  const unexpectedRequests: SeenRequest[] = [];

  const previousEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  const previousFetch = globalThis.fetch;

  process.env.NEXT_PUBLIC_SUPABASE_URL = STUB_SUPABASE_URL;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = STUB_ANON_KEY;

  const respondWithRows = (matching: StoredPersonaRow[], select: string | null, headers: Headers) => {
    const body = matching.map((row) => pickColumns(row, select));
    if (!(headers.get('accept') ?? '').includes(SINGLE_OBJECT_ACCEPT)) {
      return Response.json(body);
    }
    const [only] = body;
    if (body.length !== 1 || only === undefined) {
      return Response.json(
        {
          code: 'PGRST116',
          details: `The result contains ${body.length} rows`,
          hint: null,
          message: 'Cannot coerce the result to a single JSON object',
        },
        { status: 406 }
      );
    }
    return Response.json(only);
  };

  globalThis.fetch = async (input, init) => {
    const { url, method, headers, request } = describeRequest(input, init);
    const refuse = (reason: string): never => {
      unexpectedRequests.push({ method, url });
      throw new Error(`supabasePersonasStub: unexpected request ${method} ${url} (${reason})`);
    };

    const parsed = new URL(url);
    if (parsed.origin !== STUB_SUPABASE_URL) {
      return refuse('not the stubbed Supabase host');
    }

    if (parsed.pathname === '/auth/v1/user' && method === 'GET') {
      return Response.json({
        id: options.userId,
        app_metadata: {},
        user_metadata: {},
        aud: 'authenticated',
        created_at: '2026-01-01T00:00:00Z',
      });
    }

    if (parsed.pathname !== '/rest/v1/personas') {
      return refuse('unknown path');
    }

    requests.push({ method, url });

    for (const key of parsed.searchParams.keys()) {
      if (!KNOWN_QUERY_KEYS.has(key)) {
        return refuse(`unknown query parameter "${key}"`);
      }
    }
    const select = parsed.searchParams.get('select');
    const idFilter = readEqFilter(parsed.searchParams, 'id');
    const userIdFilter = readEqFilter(parsed.searchParams, 'userId');
    const limitParam = parsed.searchParams.get('limit');
    if (limitParam !== null && !/^\d+$/.test(limitParam)) {
      return refuse(`unsupported limit "${limitParam}"`);
    }
    const filtered = rows.filter(
      (row) =>
        (idFilter === undefined || String(row.id) === idFilter) &&
        (userIdFilter === undefined || row.userId === userIdFilter)
    );
    // PostgREST applies the limit before it checks for a single object.
    const matching = limitParam === null ? filtered : filtered.slice(0, Number(limitParam));

    if (method === 'GET') {
      if (options.failRead) {
        return Response.json(
          { code: 'XX000', details: null, hint: null, message: 'supabasePersonasStub: read failed' },
          { status: 500 }
        );
      }
      return respondWithRows(matching, select, headers);
    }

    if (method === 'PATCH') {
      const patch = await readJsonBody(init, request);
      for (const row of matching) {
        Object.assign(row, patch);
      }
      return respondWithRows(matching, select, headers);
    }

    return refuse('unsupported method');
  };

  const restore = () => {
    globalThis.fetch = previousFetch;
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  return { rows, requests, unexpectedRequests, restore };
}
