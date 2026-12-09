import React, { useState } from 'react';
import { useRouter } from 'next/navigation';

export default function AuthForm() {
  const router = useRouter();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const handleGoogle = async () => {
    setLoading(true);
    setError(null);
    
    try {
      // Start PKCE in the browser so its code verifier survives in the user's cookies.
      const { createClient } = await import('@/lib/auth/supabaseClient.client');
      const supabase = createClient();
      const { data, error: signInError } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: `${window.location.origin}/api/auth/callback` },
      });
      if (signInError || !data.url) {
        setError(signInError?.message || 'Google login failed');
        return;
      }
      window.location.assign(data.url);
    } catch (error) {
      console.error('[AuthForm] Google login error', {
        message: error instanceof Error ? error.message : String(error),
        name: error instanceof Error ? error.name : undefined,
        stack: error instanceof Error ? error.stack : undefined,
      });
      setError('Google login failed');
    } finally {
      setLoading(false);
    }
  };

  const handleFacebook = async () => {
    setLoading(true);
    setError(null);
    
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ provider: 'facebook' }),
      });

      const data = await response.json();

      if (data.error) {
        setError(data.error);
        return;
      }

      if (data.url) {
        // Redirect to Facebook OAuth
        window.location.href = data.url;
      }
    } catch (error) {
      console.error('[AuthForm] Facebook login error', {
        message: error instanceof Error ? error.message : String(error),
        name: error instanceof Error ? error.name : undefined,
        stack: error instanceof Error ? error.stack : undefined,
      });
      setError('Facebook login failed');
    } finally {
      setLoading(false);
    }
  };

  /**
   * Email/password auth goes through Supabase Auth (review #16), so it creates the same
   * session cookie the dashboard and protected API routes check — exactly like OAuth.
   */
  const ensurePublicUser = async () => {
    try {
      const { authedFetch } = await import('@/lib/auth/authedFetch');
      const res = await authedFetch('/api/auth/ensure-user', { method: 'POST' });
      if (!res.ok) console.warn('[AuthForm] ensure-user failed', res.status);
    } catch (err) {
      console.warn('[AuthForm] ensure-user error', err);
    }
  };

  const authErrorMessage = (err: { message?: string; status?: number; code?: string }): string => {
    if (err.status === 429) return 'Too many attempts. Please wait a moment and try again.';
    if (err.code === 'email_not_confirmed' || /email not confirmed/i.test(err.message || '')) {
      return 'Please confirm your email address first — check your inbox for the link.';
    }
    if (err.code === 'invalid_credentials' || /invalid login credentials/i.test(err.message || '')) {
      return 'Invalid email or password.';
    }
    return err.message || 'Authentication failed';
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    setSuccess('');

    try {
      const { createClient } = await import('@/lib/auth/supabaseClient.client');
      const supabase = createClient();

      if (mode === 'login') {
        const { data, error: signInError } = await supabase.auth.signInWithPassword({ email, password });
        if (signInError || !data.session) {
          setError(authErrorMessage(signInError ?? { message: 'Login failed' }));
          return;
        }
        await ensurePublicUser();
        router.push('/dashboard');
        router.refresh();
        return;
      }

      const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || window.location.origin).replace(/\/$/, '');
      const { data, error: signUpError } = await supabase.auth.signUp({
        email,
        password,
        options: { emailRedirectTo: `${siteUrl}/api/auth/callback` },
      });
      if (signUpError) {
        setError(authErrorMessage(signUpError));
        return;
      }

      if (data.session) {
        // Email confirmation disabled on the auth server: signed in immediately.
        await ensurePublicUser();
        router.push('/dashboard');
        router.refresh();
        return;
      }

      // Confirmation required (also returned for an already-registered email, by design).
      setSuccess('Registration successful! Please check your email and click the link to activate your account.');
      setEmail('');
      setPassword('');
    } catch (err: unknown) {
      console.error('[AuthForm] Auth error (login/register)', {
        message: err instanceof Error ? err.message : String(err),
        name: err instanceof Error ? err.name : undefined,
        mode,
      });
      setError('Something went wrong. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="w-full">
      <h2 className="text-2xl font-bold text-center mb-6 text-[#334269] dark:text-white">
        {mode === 'login' ? 'Login to your account' : 'Create an account'}
      </h2>
      
      <div className="flex flex-col gap-3 mb-4">
        <button
          onClick={handleGoogle}
          className="w-full flex items-center justify-center gap-2 bg-white border border-gray-200 text-gray-800 font-semibold py-2 rounded-lg shadow hover:bg-gray-50 transition"
          disabled={loading}
        >
          <span className="i-mdi:google text-xl" />
          Continue with Google
        </button>
        <button
          onClick={handleFacebook}
          className="w-full flex items-center justify-center gap-2 bg-[#4267B2] text-white font-semibold py-2 rounded-lg shadow hover:bg-[#365899] transition"
          disabled={loading}
        >
          <span className="i-mdi:facebook text-xl" />
          Continue with Facebook
        </button>
      </div>
      
      <div className="flex items-center my-4">
        <div className="flex-grow border-t border-gray-200" />
        <span className="mx-2 text-gray-400 text-sm">or</span>
        <div className="flex-grow border-t border-gray-200" />
      </div>
      
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <input
          type="email"
          placeholder="Email"
          autoComplete="email"
          value={email}
          onChange={e => setEmail(e.target.value)}
          className="px-4 py-2 rounded-lg border border-gray-300 focus:outline-none focus:ring-2 focus:ring-[#f3aacb]"
          required
        />
        <input
          type="password"
          placeholder="Password"
          minLength={6}
          autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
          value={password}
          onChange={e => setPassword(e.target.value)}
          className="px-4 py-2 rounded-lg border border-gray-300 focus:outline-none focus:ring-2 focus:ring-[#f3aacb]"
          required
        />
        {error && <div className="text-red-500 text-sm text-center">{error}</div>}
        {success && <div className="text-green-500 text-sm text-center">{success}</div>}
        
        <button
          type="submit"
          className="w-full bg-[#f3aacb] text-[#334269] font-bold py-2 rounded-lg shadow hover:bg-[#e6ebfc] transition"
          disabled={loading}
        >
          {loading ? 'Loading...' : mode === 'login' ? 'Login' : 'Register'}
        </button>
      </form>
      <div className="text-center mt-4">
        {mode === 'login' ? (
          <span className="text-sm text-gray-500">
            Don&apos;t have an account?{' '}
            <button
              type="button"
              className="text-[#f3aacb] hover:underline font-semibold"
              onClick={() => setMode('register')}
            >
              Register
            </button>
          </span>
        ) : (
          <span className="text-sm text-gray-500">
            Already have an account?{' '}
            <button
              type="button"
              className="text-[#f3aacb] hover:underline font-semibold"
              onClick={() => setMode('login')}
            >
              Login
            </button>
          </span>
        )}
      </div>
    </div>
  );
} 
