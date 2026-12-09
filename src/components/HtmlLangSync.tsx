'use client';

import { useEffect } from 'react';
import { applyDocumentLocale, defaultLocale } from '@/config/i18n';

/** Sets `<html lang>` from the stored UI locale on first load (the root layout renders `en`). */
export default function HtmlLangSync() {
  useEffect(() => {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem('locale');
    } catch {
      // storage unavailable — keep the default
    }
    applyDocumentLocale(stored || defaultLocale);
  }, []);
  return null;
}
