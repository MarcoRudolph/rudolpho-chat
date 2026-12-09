'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import LanguageSwitcher from '@/components/LanguageSwitcher';
import { authedFetch } from '@/lib/auth/authedFetch';
import { useI18n } from '@/hooks/useI18n';

const SUPPORT_EMAIL = 'info@rudolpho-chat.de';
const MIN_PASSWORD_LENGTH = 8;

type Status = { kind: 'ok' | 'error'; text: string } | null;

export default function SettingsPage() {
  const router = useRouter();
  const [locale, setLocale] = useState('en');
  const { t } = useI18n(locale);
  const [loading, setLoading] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [userId, setUserId] = useState<string | null>(null);
  const [currentEmail, setCurrentEmail] = useState('');
  // Review #20: account controls are real actions (Supabase Auth), not decorative buttons.
  const [openForm, setOpenForm] = useState<'email' | 'password' | null>(null);
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountStatus, setAccountStatus] = useState<Status>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    localStorage.setItem('chatboxLoginProvider', 'instagram');
  }, []);

  useEffect(() => {
    let mounted = true;
    const fetchUser = async () => {
      try {
        const { createClient } = await import('@/lib/auth/supabaseClient.client');
        const supabase = createClient();
        const { data: { user } } = await supabase.auth.getUser();
        if (mounted && user?.id) setUserId(user.id);
        if (mounted && user?.email) setCurrentEmail(user.email);
      } catch {
        // Ignore - user may not be logged in or config missing
      }
    };
    fetchUser();
    return () => { mounted = false; };
  }, []);

  const toggleForm = (form: 'email' | 'password') => {
    setAccountStatus(null);
    setOpenForm((prev) => (prev === form ? null : form));
  };

  const handleChangeEmail = async (e: FormEvent) => {
    e.preventDefault();
    const email = newEmail.trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setAccountStatus({ kind: 'error', text: t('settings.account.emailInvalid') });
      return;
    }
    setAccountBusy(true);
    setAccountStatus(null);
    try {
      const { createClient } = await import('@/lib/auth/supabaseClient.client');
      const supabase = createClient();
      const { error } = await supabase.auth.updateUser(
        { email },
        { emailRedirectTo: `${window.location.origin}/settings` }
      );
      if (error) throw error;
      setAccountStatus({ kind: 'ok', text: t('settings.account.emailConfirmationSent') });
      setNewEmail('');
      setOpenForm(null);
    } catch (error) {
      console.error('Change email error:', error);
      setAccountStatus({ kind: 'error', text: t('settings.account.emailChangeFailed') });
    } finally {
      setAccountBusy(false);
    }
  };

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setAccountStatus({ kind: 'error', text: t('settings.account.passwordTooShort', { min: MIN_PASSWORD_LENGTH }) });
      return;
    }
    if (newPassword !== confirmPassword) {
      setAccountStatus({ kind: 'error', text: t('settings.account.passwordMismatch') });
      return;
    }
    setAccountBusy(true);
    setAccountStatus(null);
    try {
      const { createClient } = await import('@/lib/auth/supabaseClient.client');
      const supabase = createClient();
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;
      setAccountStatus({ kind: 'ok', text: t('settings.account.passwordChanged') });
      setNewPassword('');
      setConfirmPassword('');
      setOpenForm(null);
    } catch (error) {
      console.error('Change password error:', error);
      setAccountStatus({ kind: 'error', text: t('settings.account.passwordChangeFailed') });
    } finally {
      setAccountBusy(false);
    }
  };

  const handleLogout = async () => {
    try {
      setLoading(true);
      localStorage.clear();
      
      // Only import and create Supabase client on the client side
      const { createClient } = await import('@/lib/auth/supabaseClient.client');
      const supabase = createClient();
      
      await supabase.auth.signOut();
      router.push('/');
    } catch (error) {
      console.error('Logout error:', error);
      router.push('/');
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteUserData = async () => {
    try {
      setDeleteLoading(true);
      
      // Get user ID from session
      const { createClient } = await import('@/lib/auth/supabaseClient.client');
      const supabase = createClient();
      
      const { data: { user } } = await supabase.auth.getUser();
      if (!user?.id) {
        alert(t('settings.deleteData.userNotFound'));
        return;
      }

      // Call API to delete user data
      const response = await authedFetch('/api/delete-user-data', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ userId: user.id }),
      });

      if (!response.ok) {
        throw new Error('Failed to delete user data');
      }

      // Clear local storage (keep the UI language)
      localStorage.clear();
      localStorage.setItem('locale', locale);
      
      alert(t('settings.deleteData.success'));
      router.push('/dashboard?refresh=true');
      
    } catch (error) {
      console.error('Error deleting user data:', error);
      alert(t('settings.deleteData.failed'));
    } finally {
      setDeleteLoading(false);
      setShowDeleteDialog(false);
    }
  };

  return (
    <div className="min-h-screen p-4 md:p-6" style={{ background: 'linear-gradient(135deg, #1b1f2b, #2b2e47, #313c5c)' }}>
      <div className="max-w-4xl mx-auto">
        {/* Header */}
        <div className="flex items-center justify-between mb-8">
          <h1 className="text-3xl md:text-4xl font-extrabold text-white">
            {t('settings.title')}
          </h1>
          <Link
            href="/dashboard"
            className="px-4 py-2 bg-[#f3aacb] text-[#334269] font-semibold rounded-lg hover:bg-[#e6ebfc] transition-colors"
          >
            {t('settings.backToDashboard')}
          </Link>
        </div>

        {/* Settings Sections */}
        <div className="space-y-6">
          {/* Language */}
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
            <h2 className="text-2xl font-bold mb-4 text-[#f3aacb]">{t('settings.language.title')}</h2>
            <div className="p-4 bg-[#1a1f2e] rounded-lg">
              <p className="text-sm text-gray-400 mb-4">
                {t('settings.language.description')}
              </p>
              <LanguageSwitcher variant="buttons" userId={userId ?? undefined} onLocaleChange={setLocale} />
            </div>
          </div>

          {/* Account Settings */}
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
            <h2 className="text-2xl font-bold mb-4 text-[#f3aacb]">{t('settings.account.title')}</h2>
            <div className="space-y-4">
              {accountStatus && (
                <p
                  role={accountStatus.kind === 'error' ? 'alert' : 'status'}
                  className={`rounded-lg p-3 text-sm ${accountStatus.kind === 'error' ? 'bg-red-500/20 text-red-200' : 'bg-green-500/20 text-green-200'}`}
                >
                  {accountStatus.text}
                </p>
              )}
              <div className="p-4 bg-[#1a1f2e] rounded-lg">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <h3 className="font-semibold">{t('settings.account.changeEmail')}</h3>
                    <p className="text-sm text-gray-400">
                      {t('settings.account.changeEmailDescription')}
                      {currentEmail && <> ({currentEmail})</>}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => toggleForm('email')}
                    aria-expanded={openForm === 'email'}
                    aria-controls="change-email-form"
                    className="px-4 py-2 bg-[#f3aacb] text-[#334269] font-semibold rounded-lg hover:bg-[#e6ebfc] transition-colors"
                  >
                    {t('settings.account.change')}
                  </button>
                </div>
                {openForm === 'email' && (
                  <form id="change-email-form" onSubmit={handleChangeEmail} className="mt-4 flex flex-col gap-3 md:flex-row md:items-end">
                    <div className="flex-1">
                      <label htmlFor="settings-new-email" className="mb-1 block text-sm text-gray-300">
                        {t('settings.account.newEmailLabel')}
                      </label>
                      <input
                        id="settings-new-email"
                        type="email"
                        autoComplete="email"
                        required
                        value={newEmail}
                        onChange={(e) => setNewEmail(e.target.value)}
                        className="w-full rounded-lg border border-white/20 bg-white px-3 py-2 text-sm text-black"
                      />
                    </div>
                    <button type="submit" disabled={accountBusy} className="px-4 py-2 bg-[#f3aacb] text-[#334269] font-semibold rounded-lg hover:bg-[#e6ebfc] transition-colors disabled:opacity-50">
                      {accountBusy ? t('common.loading') : t('common.save')}
                    </button>
                  </form>
                )}
              </div>

              <div className="p-4 bg-[#1a1f2e] rounded-lg">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <h3 className="font-semibold">{t('settings.account.changePassword')}</h3>
                    <p className="text-sm text-gray-400">{t('settings.account.changePasswordDescription')}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => toggleForm('password')}
                    aria-expanded={openForm === 'password'}
                    aria-controls="change-password-form"
                    className="px-4 py-2 bg-[#f3aacb] text-[#334269] font-semibold rounded-lg hover:bg-[#e6ebfc] transition-colors"
                  >
                    {t('settings.account.change')}
                  </button>
                </div>
                {openForm === 'password' && (
                  <form id="change-password-form" onSubmit={handleChangePassword} className="mt-4 grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
                    <div>
                      <label htmlFor="settings-new-password" className="mb-1 block text-sm text-gray-300">
                        {t('settings.account.newPasswordLabel')}
                      </label>
                      <input
                        id="settings-new-password"
                        type="password"
                        autoComplete="new-password"
                        required
                        minLength={MIN_PASSWORD_LENGTH}
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        className="w-full rounded-lg border border-white/20 bg-white px-3 py-2 text-sm text-black"
                      />
                    </div>
                    <div>
                      <label htmlFor="settings-confirm-password" className="mb-1 block text-sm text-gray-300">
                        {t('settings.account.confirmPasswordLabel')}
                      </label>
                      <input
                        id="settings-confirm-password"
                        type="password"
                        autoComplete="new-password"
                        required
                        minLength={MIN_PASSWORD_LENGTH}
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        className="w-full rounded-lg border border-white/20 bg-white px-3 py-2 text-sm text-black"
                      />
                    </div>
                    <button type="submit" disabled={accountBusy} className="px-4 py-2 bg-[#f3aacb] text-[#334269] font-semibold rounded-lg hover:bg-[#e6ebfc] transition-colors disabled:opacity-50">
                      {accountBusy ? t('common.loading') : t('common.save')}
                    </button>
                  </form>
                )}
              </div>
            </div>
          </div>

          {/* Privacy & Data */}
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
            <h2 className="text-2xl font-bold mb-4 text-[#f3aacb]">{t('settings.privacy.title')}</h2>
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-4 p-4 bg-[#1a1f2e] rounded-lg">
                <div>
                  <h3 className="font-semibold">{t('settings.privacy.downloadData')}</h3>
                  <p className="text-sm text-gray-400">{t('settings.privacy.downloadDataDescription', { email: SUPPORT_EMAIL })}</p>
                </div>
                {/* Review #20: no in-app export yet — offer the real (email) request path instead of a dead button. */}
                <a
                  href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(t('settings.privacy.downloadDataMailSubject'))}`}
                  className="px-4 py-2 bg-[#f3aacb] text-[#334269] font-semibold rounded-lg hover:bg-[#e6ebfc] transition-colors whitespace-nowrap"
                >
                  {t('settings.privacy.requestByEmail')}
                </a>
              </div>
              
              <div className="flex items-center justify-between gap-4 p-4 bg-[#1a1f2e] rounded-lg">
                <div>
                  <h3 className="font-semibold text-orange-400">{t('settings.privacy.deleteUserData')}</h3>
                  <p className="text-sm text-gray-400">{t('settings.privacy.deleteUserDataDescription')}</p>
                </div>
                <button 
                  type="button"
                  onClick={() => setShowDeleteDialog(true)}
                  className="px-4 py-2 bg-orange-600 text-white font-semibold rounded-lg hover:bg-orange-700 transition-colors whitespace-nowrap"
                >
                  {t('settings.privacy.deleteUserDataButton')}
                </button>
              </div>
              
              <div className="flex items-center justify-between gap-4 p-4 bg-[#1a1f2e] rounded-lg">
                <div>
                  <h3 className="font-semibold text-red-400">{t('settings.privacy.deleteAccount')}</h3>
                  <p className="text-sm text-gray-400">{t('settings.privacy.deleteAccountDescription')}</p>
                </div>
                <Link
                  href="/delete-account"
                  className="px-4 py-2 bg-red-600 text-white font-semibold rounded-lg hover:bg-red-700 transition-colors whitespace-nowrap"
                >
                  {t('settings.privacy.deleteAccount')}
                </Link>
              </div>
            </div>
          </div>

          {/* Notifications — Review #20: no configurable notifications exist; say so honestly. */}
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
            <h2 className="text-2xl font-bold mb-4 text-[#f3aacb]">{t('settings.notifications.title')}</h2>
            <div className="p-4 bg-[#1a1f2e] rounded-lg">
              <h3 className="font-semibold">{t('settings.notifications.email')}</h3>
              <p className="text-sm text-gray-400">{t('settings.notifications.emailDescription')}</p>
            </div>
          </div>

          {/* Chat Box Login Provider */}
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
            <h2 className="text-2xl font-bold mb-4 text-[#f3aacb]">{t('settings.integration.title')}</h2>
            <div className="p-4 bg-[#1a1f2e] rounded-lg space-y-3">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <h3 className="font-semibold">{t('settings.integration.loginProvider')}</h3>
                  <p className="text-sm text-gray-400">
                    {t('settings.integration.loginProviderDescription')}
                  </p>
                </div>
                <span className="px-3 py-1 rounded-md bg-green-700/30 border border-green-500/40 text-sm font-semibold text-green-200">
                  Instagram Login
                </span>
              </div>
              <div className="text-sm text-gray-300">
                {t('settings.integration.currentMode')}{' '}
                <span className="font-semibold text-white">
                  Instagram Login
                </span>
              </div>
            </div>
          </div>

          {/* Logout Section */}
          <div className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white">
            <h2 className="text-2xl font-bold mb-4 text-[#f3aacb]">{t('settings.session.title')}</h2>
            <div className="flex items-center justify-between p-4 bg-[#1a1f2e] rounded-lg">
              <div>
                <h3 className="font-semibold">{t('settings.session.logout')}</h3>
                <p className="text-sm text-gray-400">{t('settings.session.logoutDescription')}</p>
              </div>
              <button
                type="button"
                onClick={handleLogout}
                disabled={loading}
                className="px-4 py-2 bg-gray-600 text-white font-semibold rounded-lg hover:bg-gray-700 transition-colors disabled:opacity-50"
              >
                {loading ? t('settings.session.loggingOut') : t('settings.session.logout')}
              </button>
            </div>
          </div>
        </div>

        {/* Delete User Data Confirmation Dialog */}
        <Dialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
          <DialogContent className="bg-white text-black">
            <DialogHeader>
              <DialogTitle className="text-xl font-bold text-red-600">{t('settings.privacy.deleteUserData')}</DialogTitle>
              <DialogDescription className="text-gray-700">
                {t('settings.deleteData.confirm')}
              </DialogDescription>
            </DialogHeader>
            
            <div className="py-4">
              <h4 className="font-semibold text-gray-800 mb-2">{t('settings.deleteData.whatIsDeleted')}</h4>
              <ul className="text-sm text-gray-600 space-y-1">
                {(['personas', 'chats', 'subscription', 'settings', 'productLinks'] as const).map((item) => (
                  <li key={item}>• {t(`settings.deleteData.items.${item}`)}</li>
                ))}
              </ul>
              
              <div className="mt-4 p-3 bg-blue-50 border border-blue-200 rounded-lg">
                <p className="text-sm text-blue-800">
                  <strong>{t('settings.deleteData.noteLabel')}</strong> {t('settings.deleteData.note')}
                </p>
              </div>
            </div>

            <DialogFooter className="flex gap-3">
              <button
                type="button"
                onClick={() => setShowDeleteDialog(false)}
                className="px-4 py-2 text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                onClick={handleDeleteUserData}
                disabled={deleteLoading}
                className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {deleteLoading ? t('settings.deleteData.deleting') : t('settings.privacy.deleteUserDataButton')}
              </button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
}
