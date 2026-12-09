/** Registers through Supabase Auth (review #16); the legacy /api/register created no session. */
export async function register(email: string, password: string) {
  try {
    const { createClient } = await import('@/lib/auth/supabaseClient.client');
    const supabase = createClient();
    return supabase.auth.signUp({
      email,
      password,
      options: { emailRedirectTo: `${window.location.origin}/api/auth/callback` },
    });
  } catch (error) {
    console.error('Error creating Supabase client:', error);
    return { error: { message: 'Authentication service unavailable' } };
  }
}

export async function signUp(email: string, password: string) {
  return register(email, password);
}

export async function signIn(email: string, password: string) {
  try {
    const { createClient } = await import('@/lib/auth/supabaseClient.client');
    const supabase = createClient();
    
    return supabase.auth.signInWithPassword({ email, password });
  } catch (error) {
    console.error('Error creating Supabase client:', error);
    return { error: { message: 'Authentication service unavailable' } };
  }
}

export async function signOut() {
  try {
    const { createClient } = await import('@/lib/auth/supabaseClient.client');
    const supabase = createClient();
    
    return supabase.auth.signOut();
  } catch (error) {
    console.error('Error creating Supabase client:', error);
    return { error: { message: 'Authentication service unavailable' } };
  }
} 