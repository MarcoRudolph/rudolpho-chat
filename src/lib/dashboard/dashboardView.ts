export const DASHBOARD_VIEWS = ['instagram', 'telegram', 'live', 'craft'] as const; // menu order
export type DashboardView = (typeof DASHBOARD_VIEWS)[number];

export function parseDashboardView(raw: string | null | undefined): DashboardView {
  return DASHBOARD_VIEWS.find((v) => v === raw) ?? 'live';
}

/** Sets/overwrites `view`, keeps every other param and the #fragment; returns an absolute href. */
export function withDashboardView(href: string, view: DashboardView): string {
  const url = new URL(href);
  url.searchParams.set('view', view);
  return url.toString();
}
