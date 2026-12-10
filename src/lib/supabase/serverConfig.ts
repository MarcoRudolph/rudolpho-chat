import { getCloudflareContext } from "@opennextjs/cloudflare";

export type SupabaseServerConfig = {
  url: string;
  anonKey: string;
};

function readFromBindings(name: string): string | undefined {
  try {
    const ctx = getCloudflareContext();
    const val = (ctx.env as Record<string, unknown> | undefined)?.[name];
    return typeof val === "string" && val.length > 0 ? val : undefined;
  } catch {
    return undefined;
  }
}

function readEnv(name: string): string | undefined {
  return process.env[name] || readFromBindings(name);
}

/**
 * The browser bundle gets NEXT_PUBLIC_* inlined at build time, and Supabase derives its auth
 * cookie names from the URL host. The server must therefore use the same URL/key pair as the
 * browser: a complete build-time pair wins; otherwise the whole pair comes from runtime vars.
 * URL and key are never mixed across the two sources.
 */
export function resolveSupabaseServerConfig(
  buildTime: { url?: string; anonKey?: string },
  readRuntime: (name: string) => string | undefined
): SupabaseServerConfig | null {
  if (buildTime.url && buildTime.anonKey) {
    return { url: buildTime.url, anonKey: buildTime.anonKey };
  }

  const url =
    readRuntime("NEXT_PUBLIC_SUPABASE_URL") ||
    readRuntime("SUPABASE_URL");

  const anonKey =
    readRuntime("NEXT_PUBLIC_SUPABASE_KEY") ||
    readRuntime("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY") ||
    readRuntime("NEXT_PUBLIC_SUPABASE_ANON_KEY") ||
    readRuntime("SUPABASE_ANON_KEY") ||
    readRuntime("SUPABASE_PUBLISHABLE_KEY");

  if (!url || !anonKey) {
    return null;
  }

  return { url, anonKey };
}

export function getSupabaseServerConfig(): SupabaseServerConfig | null {
  // Static references on purpose: Next inlines them at build time, exactly as in the browser
  // bundle (same key precedence as src/lib/auth/supabaseClient.client.ts).
  return resolveSupabaseServerConfig(
    {
      url: process.env.NEXT_PUBLIC_SUPABASE_URL,
      anonKey:
        process.env.NEXT_PUBLIC_SUPABASE_KEY ||
        process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY ||
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    },
    readEnv
  );
}
