import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';

import { api } from '@/shared/api';
import { Button, Input } from '@/shared/ui';
import type { ClaudeAccountSummary, ClaudeBillingStatus, ClaudeCreditStatus } from '@/shared/types';
import { formatCreditCycleDay } from '@/shared/utils';

type UsageLimit = {
  kind: string;
  label: string;
  percent: number;
  severity: 'normal' | 'warning' | 'critical';
  resetsAt: number;
  active: boolean;
};

type UsageSnapshot = {
  limits: UsageLimit[];
  fetchedAt: number;
  loginRequired?: boolean;
  billing?: ClaudeBillingStatus;
  credit?: ClaudeCreditStatus;
  /** Every subscription in order; the CLI login's bars are `limits` above, the others carry their own. */
  accounts?: ClaudeAccountSummary[];
};

const POLL_INTERVAL_MS = 60_000;
const LONG_PRESS_MS = 500;
const STALE_USAGE_MS = 15 * 60_000;
const SESSION_WINDOW_MS = 5 * 3_600_000;
const WEEKLY_WINDOW_MS = 7 * 86_400_000;

const FILL_BY_SEVERITY: Record<UsageLimit['severity'], string> = {
  normal: 'bg-muted-foreground/70',
  warning: 'bg-amber-500',
  critical: 'bg-red-500',
};

/* How far through its window a limit sits. The fill running short of this zone means spending below pace. */
function windowElapsed(limit: UsageLimit, now: number): number {
  if (!limit.resetsAt) return 0;
  const span = limit.kind === 'session' ? SESSION_WINDOW_MS : WEEKLY_WINDOW_MS;
  return Math.max(0, Math.min(100, Math.round((100 * (span - (limit.resetsAt - now))) / span)));
}

/* Two units, because "2h" hides the difference between 1h31m and 2h29m when pacing against a reset. */
function formatUntil(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24 ? ` ${hours % 24}h` : ''}`;
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}
function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${Math.max(minutes, 0)}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/* The reset that matters is the one currently limiting, falling back to the longest-dated limit. */
function pickReset(limits: UsageLimit[]): number {
  const active = limits.find((limit) => limit.active && limit.resetsAt);
  if (active) return active.resetsAt;
  return Math.max(0, ...limits.map((limit) => limit.resetsAt));
}

/** Rendered by SidebarFooter: the Claude plan's session and weekly limits as bars; clicking refetches them. */
export default function SidebarUsage({ t }: { t: TFunction }) {
  // The last reading from the server; null until the first response so nothing renders before there is data.
  const [usage, setUsage] = useState<UsageSnapshot | null>(null);
  // True while a click-triggered refetch runs, so the footer line can say so and a second click is ignored.
  const [refreshing, setRefreshing] = useState(false);
  // The clock the ages, reset countdowns and pace zones are measured against; advanced on every poll so they keep counting.
  const [now, setNow] = useState(() => Date.now());
  // Open while the usage token has to be renewed by signing in; holds the pasted code and the last failure.
  const [login, setLogin] = useState<{ code: string; error: string | null; busy: boolean } | null>(null);
  // True while a click on the API switch is saved, so a second click is ignored.
  const [switching, setSwitching] = useState(false);
  // Below md the panel shows only the in-use account's session bar until tapped open; md and up always show everything.
  const [expanded, setExpanded] = useState(false);
  // A pending long-press refetch, and whether the press already fired it so the click that follows is swallowed.
  const longPressTimer = useRef<number | null>(null);
  const longPressFired = useRef(false);

  const load = useCallback(async () => {
    const response = await api.usage.get();
    if (response.ok) setUsage(await response.json());
    setNow(Date.now());
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const refresh = async () => {
    if (refreshing) return;
    if (usage?.loginRequired) {
      setLogin((current) => current ?? { code: '', error: null, busy: false });
      return;
    }
    setRefreshing(true);
    try {
      const response = await api.usage.refresh();
      if (response.ok) {
        const next: UsageSnapshot = await response.json();
        setUsage(next);
        if (next.loginRequired) setLogin({ code: '', error: null, busy: false });
      }
    } finally {
      setNow(Date.now());
      setRefreshing(false);
    }
  };

  const openSignIn = async () => {
    // Opened before the request so the browser treats it as part of the click and does not block it as a popup.
    const tab = window.open('', '_blank');
    const response = await api.usage.startLogin();
    if (!response.ok) {
      tab?.close();
      setLogin((current) => current && { ...current, error: `HTTP ${response.status}` });
      return;
    }
    const { url } = await response.json();
    if (tab) tab.location.href = url;
    else window.open(url, '_blank');
  };

  const submitCode = async () => {
    if (!login?.code.trim() || login.busy) return;
    setLogin({ ...login, busy: true, error: null });
    const response = await api.usage.completeLogin(login.code.trim());
    const body = await response.json();
    if (!response.ok) {
      setLogin({ ...login, busy: false, error: body.error ?? `HTTP ${response.status}` });
      return;
    }
    setUsage(body);
    setNow(Date.now());
    setLogin(body.loginRequired ? { code: '', busy: false, error: null } : null);
  };

  const setApiFallback = async (armed: boolean) => {
    if (switching) return;
    setSwitching(true);
    try {
      const response = await api.usage.setClaudeApiFallback(armed);
      if (response.ok) {
        const nextBilling: ClaudeBillingStatus = await response.json();
        setUsage((current) => current && { ...current, billing: nextBilling });
      }
    } finally {
      setSwitching(false);
    }
  };

  const billing = usage?.billing;
  const credit = usage?.credit;
  // The organization's total includes this app's own key spend, so it replaces the local count once read.
  const org = credit?.org;
  if (!usage || (usage.limits.length === 0 && !billing?.keySource && !org)) return null;
  const spendToday = org ? t('usage.orgSpendToday', { amount: `${formatUsd(org.today)}${org.todayUnpriced ? '+' : ''}` }) : t('usage.apiSpendToday', { amount: formatUsd(billing?.spend.today ?? 0) });
  const cycleSpend = formatUsd(org ? org.cycle : billing?.spend.cycle ?? 0);
  const since = credit ? formatCreditCycleDay(credit.cycleStart) : '';
  const spendCycle = credit?.amount
    ? t('usage.spendOfSince', { amount: cycleSpend, total: `$${credit.amount}`, since })
    : t('usage.spendSince', { amount: cycleSpend, since });

  const stale = !usage.fetchedAt || now - usage.fetchedAt > STALE_USAGE_MS;
  const resetsAt = pickReset(usage.limits);
  let status = usage.fetchedAt ? t('usage.asOf', { age: formatAge(now - usage.fetchedAt) }) : t('usage.noReading');
  if (usage.loginRequired) status = t('usage.signInNeeded');
  else if (stale && usage.fetchedAt) status += `, ${t('usage.clickToRefresh')}`;
  if (refreshing) status = t('usage.refreshing');
  // With extra subscriptions, each one's bars sit under its name; the one runs go to now is in bold.
  const accounts = usage.accounts ?? [];
  const groups = (accounts.length > 1 ? accounts : [{ id: 'login', label: '', limits: usage.limits } as ClaudeAccountSummary])
    .map((account) => ({
      id: account.id,
      label: account.label,
      limits: account.id === 'login' ? usage.limits : account.limits,
      inUse: billing?.mode === 'subscription' && billing.account?.id === account.id,
    }));
  // The one bar kept on a narrow screen while collapsed: the session limit of the account in use.
  const primaryGroup = groups.find((group) => group.inUse) ?? groups[0];
  const primaryLimit = primaryGroup.limits.find((limit) => limit.kind === 'session') ?? primaryGroup.limits[0];
  const collapsedHidden = expanded ? '' : 'max-md:hidden';
  const cancelLongPress = () => {
    if (longPressTimer.current !== null) window.clearTimeout(longPressTimer.current);
    longPressTimer.current = null;
  };
  // Tapping on a narrow screen folds the bars open and shut, so refetching there is a long press.
  const startLongPress = () => {
    cancelLongPress();
    longPressFired.current = false;
    longPressTimer.current = window.setTimeout(() => {
      longPressTimer.current = null;
      longPressFired.current = true;
      navigator.vibrate?.(20);
      void refresh();
    }, LONG_PRESS_MS);
  };
  const handleClick = () => {
    if (longPressFired.current) {
      longPressFired.current = false;
      return;
    }
    if (window.matchMedia('(min-width: 768px)').matches) {
      void refresh();
      return;
    }
    setExpanded(!expanded);
  };
  const tooltip = groups.flatMap((group) => group.limits.map((limit) => ({ ...limit, label: groups.length > 1 ? `${group.label} ${limit.label}` : limit.label }))).map((limit) => `${limit.label}: ${limit.percent}% used${limit.resetsAt ? `, ${windowElapsed(limit, now)}% elapsed, resets in ${formatUntil(limit.resetsAt - now)}` : ''}`).join('\n');

  return (
    <div>
      <button
        type="button"
        onClick={handleClick}
        onTouchStart={startLongPress}
        onTouchEnd={cancelLongPress}
        onTouchMove={cancelLongPress}
        onTouchCancel={cancelLongPress}
        onContextMenu={(event) => { if (longPressTimer.current !== null || longPressFired.current) event.preventDefault(); }}
        aria-expanded={expanded}
        title={tooltip}
        className={`block w-full select-none px-4 py-2 text-left transition-opacity hover:bg-accent/40 ${stale && !refreshing && billing?.mode !== 'api_key' ? 'opacity-60 hover:opacity-100' : ''}`}
      >
        {billing?.mode === 'api_key' && (
          <div data-testid="usage-api-key-active" className="mb-1.5 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-[11px] text-amber-700 dark:text-amber-300">
            <div className="font-bold">{t(billing.loginExpired ? 'usage.loginExpired' : 'usage.apiKeyActive')}</div>
            {billing.limit && <div>{t('usage.subscriptionBackIn', { time: formatUntil(billing.limit.resetsAt - now) })}</div>}
          </div>
        )}
        {groups.map((group) => (
          <div key={group.id} className={`mt-1.5 first:mt-0 ${group === primaryGroup ? '' : collapsedHidden}`}>
            {groups.length > 1 && (
              <div className={`truncate text-[10px] ${collapsedHidden} ${group.inUse ? 'font-bold text-foreground' : 'text-muted-foreground'}`}>{group.label}</div>
            )}
            {group.limits.map((limit) => (
              <div key={limit.kind} className={`mt-1 flex items-center gap-2 first:mt-0 ${limit === primaryLimit ? '' : collapsedHidden}`}>
                <span className={`w-12 flex-none truncate text-[11px] ${limit.active ? 'font-bold text-foreground' : 'text-muted-foreground'}`}>
                  {limit.label}
                </span>
                <span className="relative block h-[5px] flex-1 overflow-hidden rounded-full bg-muted">
                  <span className="absolute inset-y-0 left-0 rounded-full bg-muted-foreground/20" style={{ width: `${windowElapsed(limit, now)}%` }} />
                  <span className={`absolute inset-y-0 left-0 rounded-full ${FILL_BY_SEVERITY[limit.severity]}`} style={{ width: `${limit.percent}%` }} />
                </span>
                <span className={`w-8 flex-none text-right text-[11px] ${limit.active ? 'font-bold text-foreground' : 'text-muted-foreground'}`}>
                  {limit.percent}%
                </span>
              </div>
            ))}
          </div>
        ))}
        <div className={`mt-1.5 flex items-baseline justify-between gap-2 text-[10px] text-muted-foreground ${collapsedHidden}`}>
          <span className="truncate">{status}</span>
          {resetsAt > 0 && <span className="flex-none whitespace-nowrap font-bold">{t('usage.resetsIn', { time: formatUntil(resetsAt - now) })}</span>}
        </div>
        {(org || billing?.keySource) && (
          <div
            data-testid="usage-api-spend"
            title={credit?.error ?? undefined}
            className={`mt-0.5 flex items-baseline justify-between gap-2 text-[10px] ${collapsedHidden} ${billing?.mode === 'api_key' ? 'text-amber-700 dark:text-amber-300' : 'text-muted-foreground'}`}
          >
            <span className="truncate">{spendToday}</span>
            <span className="flex-none whitespace-nowrap">{spendCycle}</span>
          </div>
        )}
      </button>
      {billing?.canSwitch && (
        <div className="px-4 pb-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="usage-api-switch"
            aria-pressed={billing.armed}
            disabled={switching}
            onClick={() => void setApiFallback(!billing.armed)}
            className={`h-7 w-full text-[11px] ${billing.armed ? 'border-amber-500/60 bg-amber-500/15 text-amber-700 dark:text-amber-300' : ''}`}
          >
            {billing.armed
              ? t(billing.limit ? 'usage.stopApi' : 'usage.cancelApiSwitch')
              : t(billing.limit ? 'usage.switchToApiNow' : 'usage.switchToApiAtLimit')}
          </Button>
        </div>
      )}
      {login && (
        <div data-testid="usage-login" className="space-y-1.5 px-4 pb-2 text-[11px]">
          <Button type="button" size="sm" variant="outline" className="w-full" onClick={() => void openSignIn()}>
            {t('usage.openSignIn')}
          </Button>
          <form
            className="flex gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              void submitCode();
            }}
          >
            <Input
              autoComplete="off"
              spellCheck={false}
              value={login.code}
              onChange={(event) => setLogin({ ...login, code: event.target.value })}
              placeholder={t('usage.pasteCode')}
              aria-label={t('usage.pasteCode')}
              className="h-8 bg-background text-xs"
            />
            <Button type="submit" size="sm" disabled={login.busy || !login.code.trim()}>
              {t('usage.signIn')}
            </Button>
          </form>
          {login.error && <div className="break-words text-red-600 dark:text-red-400">{login.error}</div>}
        </div>
      )}
    </div>
  );
}
