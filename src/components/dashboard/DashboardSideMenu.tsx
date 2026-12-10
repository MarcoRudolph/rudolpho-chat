'use client';

import { CheckCircle2 } from 'lucide-react';

import { useI18n } from '@/hooks/useI18n';
import { DASHBOARD_VIEWS, type DashboardView } from '@/lib/dashboard/dashboardView';
import type { TelegramStatus } from '@/lib/dashboard/telegramStatus';

type DashboardSideMenuProps = {
  locale: string;
  view: DashboardView;
  onSelect: (view: DashboardView) => void;
  instagramConnected: boolean | null;
  telegramStatus: TelegramStatus;
};

type Badge = 'connected' | 'notConnected' | 'unknown' | 'none';

const LABEL_KEYS: Record<DashboardView, string> = {
  instagram: 'connectInstagram',
  telegram: 'connectTelegram',
  live: 'live',
  craft: 'craft',
};

function instagramBadge(connected: boolean | null): Badge {
  if (connected === null) return 'none';
  return connected ? 'connected' : 'notConnected';
}

function telegramBadge(status: TelegramStatus): Badge {
  switch (status) {
    case 'connected':
      return 'connected';
    case 'disconnected':
      return 'notConnected';
    case 'error':
      return 'unknown';
    default:
      return 'none';
  }
}

export function DashboardSideMenu({
  locale,
  view,
  onSelect,
  instagramConnected,
  telegramStatus,
}: DashboardSideMenuProps) {
  const { t } = useI18n(locale);

  const badgeFor = (item: DashboardView): Badge => {
    if (item === 'instagram') return instagramBadge(instagramConnected);
    if (item === 'telegram') return telegramBadge(telegramStatus);
    return 'none';
  };

  return (
    <nav className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-3 text-white">
      <ul className="flex gap-2 overflow-x-auto md:flex-col md:overflow-visible">
        {DASHBOARD_VIEWS.map((item) => {
          const active = item === view;
          const badge = badgeFor(item);
          return (
            <li key={item}>
              <button
                type="button"
                onClick={() => onSelect(item)}
                aria-current={active ? 'page' : undefined}
                className={`flex w-full items-center justify-between gap-3 whitespace-nowrap rounded-lg px-4 py-2 text-sm font-semibold transition ${
                  active
                    ? 'bg-white text-indigo-700 shadow-sm'
                    : 'text-white/80 hover:bg-white/10 hover:text-white'
                }`}
              >
                <span>{t(`dashboard.nav.${LABEL_KEYS[item]}`)}</span>
                {badge === 'connected' && (
                  <>
                    <CheckCircle2 className="size-5 text-emerald-400" aria-hidden />
                    <span className="sr-only">{t('dashboard.nav.connected')}</span>
                  </>
                )}
                {badge === 'notConnected' && (
                  <>
                    <span
                      aria-hidden
                      className="inline-flex size-5 items-center justify-center rounded-full bg-amber-400 text-xs font-black text-slate-900 animate-pulse motion-reduce:animate-none"
                    >
                      !
                    </span>
                    <span className="sr-only">{t('dashboard.nav.notConnected')}</span>
                  </>
                )}
                {badge === 'unknown' && (
                  <>
                    <span
                      aria-hidden
                      className="inline-flex size-5 items-center justify-center rounded-full bg-white/20 text-xs font-black text-white"
                    >
                      ?
                    </span>
                    <span className="sr-only">{t('dashboard.nav.statusUnknown')}</span>
                  </>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
