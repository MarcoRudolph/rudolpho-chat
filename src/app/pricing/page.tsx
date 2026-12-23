'use client';

import React, { useEffect, useState } from 'react';
import Head from 'next/head';
import { useRouter } from 'next/navigation';
import Navbar from '@/components/Navbar';
import type { PricingCardAction } from '@/components/PricingCard';
import PricingPlans, { type PricingPlan } from '@/components/PricingPlans';
import { createClient } from '@/lib/auth/supabaseClient.client';
import { authedFetch } from '@/lib/auth/authedFetch';
import { useI18n } from '@/hooks/useI18n';
import { locales, type Locale } from '@/config/i18n';

const CHECKOUT_TIMEOUT_MS = 30_000;

const PricingPage = () => {
  const router = useRouter();
  const [checkoutLoading, setCheckoutLoading] = useState<'pro' | 'max' | null>(null);
  const [currentLocale, setCurrentLocale] = useState<string>('en');
  const { t } = useI18n(currentLocale);

  useEffect(() => {
    const saved = localStorage.getItem('locale') || 'en';
    if (locales.includes(saved as Locale)) setCurrentLocale(saved);
  }, []);

  useEffect(() => {
    document.title = 'rudolpho-chat';
  }, []);

  // Browser "back" from Stripe can restore this page with its old state, i.e. with disabled buttons.
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setCheckoutLoading(null);
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, []);

  const startCheckout = async (plan: 'pro' | 'max') => {
    try {
      setCheckoutLoading(plan);
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const userId = session?.user?.id;
      if (!userId) {
        setCheckoutLoading(null);
        router.push('/');
        return;
      }

      const response = await authedFetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, plan }),
        signal: AbortSignal.timeout(CHECKOUT_TIMEOUT_MS),
      });
      const data = await response.json();
      if (!response.ok || !data?.url) {
        throw new Error(data?.error || 'Unable to start checkout');
      }
      // The buttons stay disabled: the page remains usable until the browser has left for Stripe.
      window.location.href = data.url;
    } catch (error) {
      console.error('Checkout start failed:', error);
      alert(t('pricingPage.checkoutError'));
      setCheckoutLoading(null);
    }
  };

  const getAction = (plan: PricingPlan): PricingCardAction => {
    if (plan === 'free') {
      return { label: t('pricingPage.freeCta'), onClick: () => router.push('/') };
    }
    return {
      label:
        checkoutLoading === plan
          ? t('pricingPage.redirecting')
          : t('pricingPage.upgradeCta', { plan: t(`pricingPage.planNames.${plan}`) }),
      onClick: () => startCheckout(plan),
      disabled: checkoutLoading !== null,
    };
  };

  return (
    <>
      <Head>
        <title>rudolpho-chat</title>
      </Head>
      <div className="min-h-screen bg-gradient-to-b from-[#15192a] via-[#232946] to-[#334269]">
        <Navbar />
        <main className="pt-16 pb-16">
          <section className="mx-auto mb-12 max-w-3xl px-4">
            <h1 className="text-4xl md:text-5xl font-extrabold tracking-tight text-center bg-gradient-to-r from-[#f3aacb] via-[#a3bffa] to-[#e6ebfc] bg-clip-text text-transparent pb-1">
              {t('pricingPage.title')}
            </h1>
            <p className="mt-4 text-lg text-white/80 text-center">{t('pricingPage.subtitle')}</p>
          </section>

          <section className="mx-auto max-w-6xl px-4">
            <PricingPlans locale={currentLocale} getAction={getAction} />
          </section>
        </main>
      </div>
    </>
  );
};

export default PricingPage;
