import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { createRequestScoped } from "../lib/db/requestScoped";
import { describeDbError } from "../lib/db/describeDbError";
import * as schema from "./schema";

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>;

export type DatabaseSource = "hyperdrive" | "env" | "binding";

/**
 * Hyperdrive comes first: the Worker flag `nodejs_compat_populate_process_env` also fills
 * `process.env.POSTGRES_URL`, so checking that first would never reach the binding.
 */
export function resolveDatabase(): { url: string; source: DatabaseSource } | null {
  const bindings = currentBindings();

  const hyperdriveUrl = (bindings?.HYPERDRIVE as { connectionString?: unknown } | undefined)?.connectionString;
  if (typeof hyperdriveUrl === "string" && hyperdriveUrl.length > 0) {
    return { url: hyperdriveUrl, source: "hyperdrive" };
  }

  if (process.env.POSTGRES_URL) {
    return { url: process.env.POSTGRES_URL, source: "env" };
  }

  // In Cloudflare Workers, vars can come from bindings rather than process.env.
  const bindingUrl = bindings?.POSTGRES_URL;
  if (typeof bindingUrl === "string" && bindingUrl.length > 0) {
    return { url: bindingUrl, source: "binding" };
  }

  return null;
}

function currentBindings(): Record<string, unknown> | undefined {
  try {
    return getCloudflareContext().env as Record<string, unknown> | undefined;
  } catch {
    // No runtime context available (e.g. during build time).
    return undefined;
  }
}

export function resolvePostgresUrl(): string | null {
  return resolveDatabase()?.url ?? null;
}

/**
 * The object OpenNext keeps for the request being handled, or null outside Workers.
 * It is created anew for every request (and for every cron run).
 */
function currentRequestScope(): object | null {
  try {
    const context: unknown = getCloudflareContext();
    return typeof context === "object" && context !== null ? context : null;
  } catch {
    // No Worker request context: plain Node (next dev, scripts, build).
    return null;
  }
}

/**
 * One pool per request on Cloudflare Workers, one per process elsewhere.
 *
 * Workers tie a TCP socket to the request that opened it. A pool kept at module scope hands
 * a later request a connection that belongs to an earlier one; the query then never
 * resolves and the runtime cancels the request ("your Worker's code had hung"), which
 * reaches the browser as a 500 without a JSON body. A request's pool is dropped with it.
 */
const ensureDb = createRequestScoped<DrizzleDb>(currentRequestScope, () => {
  const connectionString = resolvePostgresUrl();
  if (!connectionString) {
    throw new Error("POSTGRES_URL is not configured in process.env or Cloudflare bindings.");
  }

  return drizzle(logFailures(new Pool({ connectionString })), { schema });
});

/**
 * Logs why a database call failed. Drizzle rethrows every failure as "Failed query: ..." and
 * keeps the reason in `cause`, which callers rarely log; without this line a connect timeout
 * and a constraint violation look the same in the logs. Bound values are never logged.
 */
function logFailures(pool: Pool): Pool {
  const report = (operation: "query" | "connect", startedAt: number) => (error: unknown) => {
    console.error("[db] call failed", {
      operation,
      elapsedMs: Date.now() - startedAt,
      errors: describeDbError(error),
    });
  };

  // An idle client that errors would otherwise be an unhandled 'error' event.
  pool.on("error", (error) => {
    console.error("[db] idle client error", { errors: describeDbError(error) });
  });

  const query = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  pool.query = ((...args: unknown[]) => {
    const startedAt = Date.now();
    const result = query(...args);
    if (result instanceof Promise) {
      result.catch(report("query", startedAt));
    }
    return result;
  }) as typeof pool.query;

  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  pool.connect = ((...args: unknown[]) => {
    const startedAt = Date.now();
    const result = connect(...args);
    if (result instanceof Promise) {
      result.catch(report("connect", startedAt));
    }
    return result;
  }) as typeof pool.connect;

  return pool;
}

export function getDb(): DrizzleDb {
  return ensureDb();
}

export function hasPostgresUrlConfig(): boolean {
  return Boolean(resolvePostgresUrl());
}

// Backwards-compatible proxy so existing `import { db } from '@/drizzle'` code keeps working.
export const db = new Proxy(
  {} as DrizzleDb,
  {
    get(_, prop, receiver) {
      return Reflect.get(ensureDb() as object, prop, receiver);
    },
  }
);
