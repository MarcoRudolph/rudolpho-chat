import { Client } from 'pg';

const NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

/**
 * Why `url` must not be used as the disposable database `expected`, or null if it may.
 * Opens no connection. Messages never contain the URL (it holds the password).
 */
export function disposableTargetError(url: string | undefined, expected: string | undefined): string | null {
  if (typeof expected !== 'string' || !NAME_PATTERN.test(expected) || expected === 'postgres') {
    return 'DISPOSABLE_DB_NAME must be a lowercase database name (a-z, 0-9, _; at most 63 characters) and must not be "postgres"';
  }
  if (typeof url !== 'string' || url === '') {
    return 'POSTGRES_URL is not set';
  }
  let effective: string | undefined;
  try {
    effective = new Client({ connectionString: url }).database;
  } catch {
    return 'POSTGRES_URL could not be parsed';
  }
  if (effective !== expected) {
    return `POSTGRES_URL does not open the disposable database "${expected}"`;
  }
  return null;
}

/** Throws unless POSTGRES_URL opens exactly DISPOSABLE_DB_NAME, checked by name and by the server. */
export async function assertDisposableDatabase(): Promise<void> {
  const url = process.env.POSTGRES_URL;
  const expected = process.env.DISPOSABLE_DB_NAME;
  const message = disposableTargetError(url, expected);
  if (message) throw new Error(message);

  const client = new Client({ connectionString: url });
  let name: unknown;
  try {
    await client.connect();
    const res = await client.query('select current_database() as name');
    name = res.rows[0]?.name;
  } finally {
    await client.end().catch(() => undefined);
  }
  if (name !== expected) {
    throw new Error(`the server reports a database other than the disposable database "${expected}"`);
  }
}
