/** Structured database diagnostics. Never emit SQL, bound values, or raw server messages. */
const MAX_DEPTH = 5;
const SAFE_CODE = /^[A-Z0-9_]{2,32}$/;
const SAFE_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/;

export type DbErrorLink = {
  name: string;
  message: string;
  code?: string;
  errno?: number;
  syscall?: string;
  constraint?: string;
};

function describeOne(error: unknown): DbErrorLink {
  if (typeof error !== 'object' || error === null) return { name: 'Error', message: 'Database operation failed' };
  const record = error as Record<string, unknown>;
  const link: DbErrorLink = {
    name: error instanceof AggregateError ? 'AggregateError' : 'Error',
    message: 'Database operation failed',
  };
  if (typeof record.code === 'string' && SAFE_CODE.test(record.code)) link.code = record.code;
  if (typeof record.errno === 'number' && Number.isInteger(record.errno)) link.errno = record.errno;
  if (typeof record.syscall === 'string' && SAFE_IDENTIFIER.test(record.syscall)) link.syscall = record.syscall;
  if (typeof record.constraint === 'string' && SAFE_IDENTIFIER.test(record.constraint)) link.constraint = record.constraint;
  return link;
}

/** Include Drizzle's cause and AggregateError children without leaking parameters or tokens. */
export function describeDbError(error: unknown): DbErrorLink[] {
  const chain: DbErrorLink[] = [];
  const seen = new Set<unknown>();
  const visit = (current: unknown, depth: number) => {
    if (current === undefined || current === null || depth >= MAX_DEPTH || seen.has(current)) return;
    seen.add(current);
    chain.push(describeOne(current));
    if (typeof current !== 'object') return;
    const record = current as { cause?: unknown; errors?: unknown };
    if (Array.isArray(record.errors)) {
      for (const inner of record.errors) visit(inner, depth + 1);
    }
    visit(record.cause, depth + 1);
  };
  visit(error, 0);
  return chain;
}
