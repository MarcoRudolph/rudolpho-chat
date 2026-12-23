'use client';

import React from 'react';
import PricingCard, { type PricingCardAction } from '@/components/PricingCard';
import {
  BILLING_PLAN_CONFIG,
  estimatedMonthlyReplies,
  getPersonaReplyMaxChars,
  TYPICAL_REPLY_CREDITS,
} from '@/lib/billing/plans';
import { useI18n } from '@/hooks/useI18n';

export type PricingPlan = 'free' | 'pro' | 'max';

const PLANS: PricingPlan[] = ['free', 'pro', 'max'];

interface PricingPlansProps {
  locale: string;
  /** Without it, the cards have no buttons. */
  getAction?: (plan: PricingPlan) => PricingCardAction;
}

/** The plan cards of the landing page dialog and of /pricing. */
const PricingPlans: React.FC<PricingPlansProps> = ({ locale, getAction }) => {
  const { t } = useI18n(locale);

  const formatCount = (value: number) => new Intl.NumberFormat(locale).format(value);
  const formatPrice = (plan: PricingPlan) =>
    new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'EUR',
      maximumFractionDigits: 0,
    }).format(BILLING_PLAN_CONFIG[plan].monthlyPriceEurCents / 100);

  return (
    <>
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-3">
        {PLANS.map((plan) => {
          const price = formatPrice(plan);
          const replies = estimatedMonthlyReplies(plan);
          const perDay = formatCount(Math.floor(replies / 30));
          const features = [
            t('pricingPage.features.credits', {
              credits: formatCount(BILLING_PLAN_CONFIG[plan].monthlyCredits),
            }),
            t('pricingPage.features.replyLength', { chars: getPersonaReplyMaxChars(plan) }),
            t('pricingPage.features.chatbot'),
          ];
          if (plan !== 'free') {
            features.push(t('landing.pricing.proFeature2'), t('landing.pricing.proFeature3'));
          }

          return (
            <PricingCard
              key={plan}
              planName={t(`pricingPage.planNames.${plan}`)}
              price={t('pricingPage.pricePerMonth', { price })}
              // {replies} stays in the text: PricingCard puts the emphasized count there.
              description={
                plan === 'free' ? t('pricingPage.volumeFree', { perDay }) : t('pricingPage.volume', { price, perDay })
              }
              highlightedCount={formatCount(replies)}
              features={features}
              badge={plan === 'pro' ? t('landing.pricing.popular') : undefined}
              action={getAction?.(plan)}
            />
          );
        })}
      </div>

      <p className="mx-auto mt-8 max-w-2xl text-center text-sm text-white/70">
        {t('pricingPage.estimateNote', { credits: TYPICAL_REPLY_CREDITS })}
      </p>
    </>
  );
};

export default PricingPlans;
