import assert from 'node:assert/strict';
import test from 'node:test';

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

test('the CLI login and an extra account are each read with their own token', async () => {
  const config = createConfig({ claude_accounts: JSON.stringify([EXTRA]) });
  const weeklyByToken: Record<string, number> = { 'login-token': 20, 'extra-token': 50 };
  const service = createClaudeAccountsService({
    config,
    fetch: async (_url, init) => new Response(JSON.stringify(usageBody(weeklyByToken[String((init!.headers as any).Authorization).replace('Bearer ', '')]))),
    loginEmail: () => 'login@example.com',
    loginAccessToken: () => 'login-token',
    now: () => NOW,
  });

  await service.refreshAllUsage();

  const weekly = (id: string) => service.limits(id).find((limit) => limit.kind === 'weekly_all')?.percent;
  assert.equal(weekly(CLAUDE_LOGIN_ACCOUNT_ID), 20);
  assert.equal(weekly('extra'), 50);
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
