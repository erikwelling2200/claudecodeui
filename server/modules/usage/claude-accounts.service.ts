import crypto from 'node:crypto';

import { CLAUDE_OAUTH_API_HEADERS, createClaudeOAuthSignIn, refreshClaudeOAuthToken } from './claude-oauth.js';
import { parseUsageResponse } from './usage-limits.js';
import type { UsageLimit } from './usage-limits.js';

/** This PC's own `claude /login`. It stands in only while no account has been added here, and is never stored. */
export const CLAUDE_LOGIN_ACCOUNT_ID = 'login';

type StoredAccount = {
  id: string;
  label: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  /** The scopes the token was granted, space-separated; absent on accounts added before they were kept. */
  scopes?: string;
  /** The last renewal failed for good; the account is skipped until it is signed in again. */
  signInRequired?: boolean;
};

type ClaudeAccountsDependencies = {
  config: { get(key: string): string | null; set(key: string, value: string): void };
  fetch: typeof globalThis.fetch;
  /** The email of this PC's own login, from `~/.claude.json`, to label it while it stands in. */
  loginEmail: () => string | null;
  /** The CLI login's current access token, or null when it is missing or expired. Only the CLI renews it. */
  loginAccessToken: () => string | null;
  now?: () => number;
};

/** One subscription in the order runs try them, as the settings list shows it. `login` is this PC's own login. */
export type ClaudeAccountSummary = {
  id: string;
  label: string;
  kind: 'login' | 'oauth';
  signInRequired: boolean;
  /** This account's own limit bars, read with its own token; empty until the first reading. */
  limits: UsageLimit[];
  usageFetchedAt: number;
};

const ACCOUNTS_KEY = 'claude_accounts';
const ORDER_KEY = 'claude_account_order';
// Kept so the bars and the limit checks have a reading right after a restart, before the first fetch lands.
const USAGE_KEY = 'claude_account_usage';
// The scopes `claude /login` asks for: runs launched with this token load the account's claude.ai connectors only
// with user:mcp_servers, and the usage bars need user:profile.
const SCOPE = 'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';
// Renewing revokes the old token at once; running processes get the new one through `onTokenChange`. This early, a
// renewal that fails for a while still lands before the token expires.
const RENEW_BEFORE_MS = 3 * 3_600_000;
const MAINTAIN_INTERVAL_MS = 5 * 60_000;
// The usage endpoint is tightly rate limited, like the CLI login's reading.
const USAGE_REFRESH_MS = 10 * 60_000;

/**
 * Keeps the Claude subscriptions runs can be billed to, in the user's order: their OAuth tokens (renewed in the
 * background), each one's usage bars, and the sign-in that adds one. Runs use this PC's own login only while no
 * subscription has been added.
 */
export function createClaudeAccountsService(dependencies: ClaudeAccountsDependencies) {
  const now = dependencies.now ?? Date.now;
  const { config } = dependencies;
  const signIn = createClaudeOAuthSignIn({ fetch: dependencies.fetch, now, scope: SCOPE });
  const usage = new Map<string, { limits: UsageLimit[]; fetchedAt: number }>(readStoredUsage());
  const tokenListeners = new Set<(id: string, accessToken: string) => void>();
  let timer: ReturnType<typeof setInterval> | null = null;

  function readStoredUsage(): [string, { limits: UsageLimit[]; fetchedAt: number }][] {
    try {
      const parsed = JSON.parse(config.get(USAGE_KEY) || '{}');
      return parsed && typeof parsed === 'object' ? Object.entries(parsed) : [];
    } catch {
      return [];
    }
  }

  function setUsage(id: string, reading: { limits: UsageLimit[]; fetchedAt: number } | null): void {
    if (reading) usage.set(id, reading);
    else usage.delete(id);
    config.set(USAGE_KEY, JSON.stringify(Object.fromEntries(usage)));
  }

  function readAccounts(): StoredAccount[] {
    try {
      const parsed = JSON.parse(config.get(ACCOUNTS_KEY) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function writeAccounts(accounts: StoredAccount[]): void {
    config.set(ACCOUNTS_KEY, JSON.stringify(accounts));
  }

  /** Every account id once: the stored order first, then anything it misses. Only this PC's login when none is added. */
  function order(): string[] {
    let stored: string[] = [];
    try {
      const parsed = JSON.parse(config.get(ORDER_KEY) || '[]');
      if (Array.isArray(parsed)) stored = parsed.filter((id) => typeof id === 'string');
    } catch {
      stored = [];
    }
    const added = readAccounts().map((account) => account.id);
    const known = added.length ? added : [CLAUDE_LOGIN_ACCOUNT_ID];
    return [...stored.filter((id) => known.includes(id)), ...known.filter((id) => !stored.includes(id))].filter((id, index, ids) => ids.indexOf(id) === index);
  }

  function setOrder(ids: string[]): void {
    const known = order();
    if (ids.length !== known.length || !known.every((id) => ids.includes(id))) throw new Error('The order must name every account once');
    config.set(ORDER_KEY, JSON.stringify(ids));
  }

  /** The token a run on this account is launched with, or null when it cannot be used now. */
  function token(id: string): string | null {
    const account = readAccounts().find((entry) => entry.id === id);
    if (!account || account.signInRequired) return null;
    if (account.expiresAt && account.expiresAt <= now()) return null;
    return account.accessToken;
  }

  /** Calls `listener` with every account's new token as it replaces the old one, until the returned function is called. */
  function onTokenChange(listener: (id: string, accessToken: string) => void): () => void {
    tokenListeners.add(listener);
    return () => { tokenListeners.delete(listener); };
  }

  function emitTokenChange(id: string, accessToken: string): void {
    for (const listener of tokenListeners) {
      try {
        listener(id, accessToken);
      } catch (error) {
        console.error('[ClaudeAccounts] A token listener failed:', error);
      }
    }
  }

  /** The scopes a run on this account tells the CLI its token has, so it loads the account's claude.ai connectors. */
  function scopes(id: string): string | null {
    if (id === CLAUDE_LOGIN_ACCOUNT_ID) return null;
    return readAccounts().find((entry) => entry.id === id)?.scopes || SCOPE;
  }

  function label(id: string): string {
    if (id === CLAUDE_LOGIN_ACCOUNT_ID) return dependencies.loginEmail() ?? 'Claude login';
    return readAccounts().find((account) => account.id === id)?.label ?? id;
  }

  function limits(id: string): UsageLimit[] {
    return usage.get(id)?.limits ?? [];
  }

  async function fetchProfileEmail(accessToken: string): Promise<string | null> {
    const response = await dependencies.fetch('https://api.anthropic.com/api/oauth/profile', { headers: { ...CLAUDE_OAUTH_API_HEADERS, Authorization: `Bearer ${accessToken}` } });
    if (!response.ok) return null;
    const body: any = await response.json().catch(() => null);
    return body?.account?.email_address ?? body?.account?.email ?? null;
  }

  async function completeSignIn(pasted: string): Promise<void> {
    const entry = await signIn.complete(pasted);
    const email = await fetchProfileEmail(entry.accessToken);
    const accounts = readAccounts();
    const existing = email ? accounts.find((account) => account.label === email) : undefined;
    const account: StoredAccount = {
      id: existing?.id ?? crypto.randomUUID(),
      label: email ?? `Account ${accounts.length + 1}`,
      accessToken: entry.accessToken,
      refreshToken: entry.refreshToken,
      expiresAt: entry.expiresAt,
      scopes: entry.scopes,
    };
    writeAccounts(existing ? accounts.map((stored) => (stored.id === existing.id ? account : stored)) : [...accounts, account]);
    emitTokenChange(account.id, account.accessToken);
    await refreshUsage(account.id).catch(() => undefined);
  }

  function remove(id: string): void {
    if (id === CLAUDE_LOGIN_ACCOUNT_ID) throw new Error("This PC's Claude login cannot be removed here");
    writeAccounts(readAccounts().filter((account) => account.id !== id));
    setUsage(id, null);
  }

  async function renew(account: StoredAccount): Promise<void> {
    if (!account.refreshToken || account.signInRequired) return;
    try {
      const renewed = await refreshClaudeOAuthToken(dependencies.fetch, account.refreshToken, SCOPE, now);
      writeAccounts(readAccounts().map((stored) => (stored.id === account.id ? { ...stored, ...renewed, signInRequired: false } : stored)));
      emitTokenChange(account.id, renewed.accessToken);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[ClaudeAccounts] Renewing ${account.label} failed: ${message}`);
      // A 4xx is a refresh token the server will never take again; anything else is retried on the next pass.
      if (/^HTTP 4\d\d/.test(message)) writeAccounts(readAccounts().map((stored) => (stored.id === account.id ? { ...stored, signInRequired: true } : stored)));
    }
  }

  async function refreshUsage(id: string): Promise<void> {
    const accessToken = id === CLAUDE_LOGIN_ACCOUNT_ID ? dependencies.loginAccessToken() : token(id);
    if (!accessToken) return;
    const response = await dependencies.fetch('https://api.anthropic.com/api/oauth/usage', { headers: { ...CLAUDE_OAUTH_API_HEADERS, Authorization: `Bearer ${accessToken}` } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const reading = parseUsageResponse(await response.json(), now());
    setUsage(id, { limits: reading.limits, fetchedAt: reading.fetchedAt });
  }

  /** Refetches every account's usage now, the CLI login included; a failed one keeps its last reading. */
  async function refreshAllUsage(): Promise<void> {
    await Promise.all(order().map((id) => refreshUsage(id).catch(() => undefined)));
  }

  /** Renews tokens close to expiry and refetches usage readings older than their interval. */
  async function maintain(): Promise<void> {
    for (const account of readAccounts()) {
      if (account.expiresAt && account.expiresAt - now() < RENEW_BEFORE_MS) await renew(account);
    }
    for (const id of order()) {
      if (now() - (usage.get(id)?.fetchedAt ?? 0) < USAGE_REFRESH_MS) continue;
      await refreshUsage(id).catch((error: unknown) => {
        console.warn(`[ClaudeAccounts] Usage for ${label(id)} failed: ${error instanceof Error ? error.message : error}`);
      });
    }
  }

  function start(): void {
    stop();
    void maintain();
    timer = setInterval(() => void maintain(), MAINTAIN_INTERVAL_MS);
    timer.unref?.();
  }

  function stop(): void {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function list(): ClaudeAccountSummary[] {
    const accounts = readAccounts();
    return order().map((id) => {
      const stored = accounts.find((account) => account.id === id);
      return {
        id,
        label: label(id),
        kind: id === CLAUDE_LOGIN_ACCOUNT_ID ? 'login' : 'oauth',
        signInRequired: Boolean(stored?.signInRequired),
        limits: limits(id),
        usageFetchedAt: usage.get(id)?.fetchedAt ?? 0,
      };
    });
  }

  return { order, setOrder, token, onTokenChange, scopes, label, limits, list, startSignIn: signIn.start, completeSignIn, remove, refreshUsage, refreshAllUsage, start, stop };
}
