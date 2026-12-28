import assert from 'node:assert/strict';
import test from 'node:test';

import { waitFor } from '@/shared/tests/wait-for.js';

import { CLAUDE_LOGIN_ACCOUNT_ID, createClaudeAccountsService } from '../claude-accounts.service.js';

const NOW = Date.parse('2026-12-21T10:00:00Z');

function createConfig(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return { get: (key: string) => values.get(key) ?? null, set: (key: string, value: string) => { values.set(key, value); }, values };
}

function usageBody(weekly: number) {
  return { five_hour: { utilization: 0, resets_at: '2026-12-21T12:00:00Z' }, seven_day: { utilization: weekly, resets_at: '2026-12-26T20:00:00Z' } };
}

const EXTRA = { id: 'extra', label: 'extra@example.com', accessToken: 'extra-token', refreshToken: null, expiresAt: null };

function bearer(init: RequestInit | undefined): string {
  return String((init!.headers as any).Authorization).replace('Bearer ', '');
}

test("with no account added, this PC's login is the only one and is read with its own token", async () => {
  const service = createClaudeAccountsService({
    config: createConfig(),
    fetch: async (_url, init) => new Response(JSON.stringify(usageBody(bearer(init) === 'login-token' ? 20 : 99))),
    loginEmail: () => 'login@example.com',
    loginAccessToken: () => 'login-token',
    now: () => NOW,
  });

  await service.refreshAllUsage();

  assert.deepEqual(service.order(), [CLAUDE_LOGIN_ACCOUNT_ID]);
  assert.equal(service.label(CLAUDE_LOGIN_ACCOUNT_ID), 'login@example.com');
  assert.equal(service.limits(CLAUDE_LOGIN_ACCOUNT_ID).find((limit) => limit.kind === 'weekly_all')?.percent, 20);
});

test("once an account is added, this PC's login drops out of the order and is not read", async () => {
  const tokensUsed: string[] = [];
  const service = createClaudeAccountsService({
    config: createConfig({ claude_accounts: JSON.stringify([EXTRA]), claude_account_order: JSON.stringify([CLAUDE_LOGIN_ACCOUNT_ID, 'extra']) }),
    fetch: async (_url, init) => { tokensUsed.push(bearer(init)); return new Response(JSON.stringify(usageBody(50))); },
    loginEmail: () => 'login@example.com',
    loginAccessToken: () => 'login-token',
    now: () => NOW,
  });

  await service.refreshAllUsage();

  assert.deepEqual(service.order(), ['extra']);
  assert.deepEqual(tokensUsed, ['extra-token']);
});

test("the account this PC is logged in to can be added like any other", async () => {
  const service = createClaudeAccountsService({
    config: createConfig(),
    fetch: async (url) => {
      if (String(url).includes('/oauth/token')) return new Response(JSON.stringify({ access_token: 'new-token', refresh_token: 'refresh', expires_in: 3600, scope: 'user:inference user:mcp_servers' }));
      if (String(url).includes('/oauth/profile')) return new Response(JSON.stringify({ account: { email_address: 'login@example.com' } }));
      return new Response(JSON.stringify(usageBody(10)));
    },
    loginEmail: () => 'login@example.com',
    loginAccessToken: () => 'login-token',
    now: () => NOW,
  });

  const state = new URL(service.startSignIn().url).searchParams.get('state');
  await service.completeSignIn(`code#${state}`);

  const [id] = service.order();
  assert.notEqual(id, CLAUDE_LOGIN_ACCOUNT_ID);
  assert.equal(service.label(id), 'login@example.com');
  assert.equal(service.token(id), 'new-token');
  assert.equal(service.scopes(id), 'user:inference user:mcp_servers');
});

test('readings survive a restart, and an expired login token leaves the last one in place', async () => {
  const config = createConfig();
  const first = createClaudeAccountsService({
    config,
    fetch: async () => new Response(JSON.stringify(usageBody(30))),
    loginEmail: () => null,
    loginAccessToken: () => 'login-token',
    now: () => NOW,
  });
  await first.refreshAllUsage();

  let fetched = false;
  const second = createClaudeAccountsService({
    config,
    fetch: async () => { fetched = true; return new Response('{}'); },
    loginEmail: () => null,
    loginAccessToken: () => null,
    now: () => NOW,
  });
  await second.refreshAllUsage();

  assert.equal(fetched, false);
  assert.equal(second.limits(CLAUDE_LOGIN_ACCOUNT_ID).find((limit) => limit.kind === 'weekly_all')?.percent, 30);
});

test('a renewed token is stored before listeners hear of it, and an unsubscribed one hears nothing', async () => {
  const account = { ...EXTRA, refreshToken: 'refresh', expiresAt: NOW + 3_600_000 };
  const service = createClaudeAccountsService({
    config: createConfig({ claude_accounts: JSON.stringify([account]) }),
    fetch: async (url) => (String(url).includes('/oauth/token')
      ? new Response(JSON.stringify({ access_token: 'renewed-token', refresh_token: 'refresh-2', expires_in: 8 * 3600 }))
      : new Response(JSON.stringify(usageBody(10)))),
    loginEmail: () => null,
    loginAccessToken: () => null,
    now: () => NOW,
  });
  const heard: unknown[] = [];
  service.onTokenChange(() => { throw new Error('a broken listener'); });
  service.onTokenChange((id, token) => { heard.push([id, token, service.token(id)]); });
  service.onTokenChange(() => { heard.push('unsubscribed'); })();

  service.start();
  await waitFor(() => heard.length > 0);
  service.stop();

  assert.deepEqual(heard, [['extra', 'renewed-token', 'renewed-token']]);
});
