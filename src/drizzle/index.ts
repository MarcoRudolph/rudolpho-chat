import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { createRequestScoped } from "../lib/db/requestScoped";
import * as schema from "./schema";

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>;

export function resolvePostgresUrl(): string | null {
  if (process.env.POSTGRES_URL) {
    return process.env.POSTGRES_URL;
  }

  // In Cloudflare Workers, vars can come from bindings rather than process.env.
  try {
    const context = getCloudflareContext();
    const bindingValue = (context.env as Record<string, unknown> | undefined)?.POSTGRES_URL;
    if (typeof bindingValue === "string" && bindingValue.length > 0) {
      return bindingValue;
    }
  } catch {
    // No runtime context available (e.g. during build time).
  }

  return null;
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

  return drizzle(new Pool({ connectionString }), { schema });
});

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
