import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import type { VerifiedCaller } from '../ports/auth.js';
import { SystemClock } from '../ports/clock.js';
import type { ProviderAdapter, ProviderCommand, ProviderOutcome } from '../providers/port.js';
import { MemoryStore } from '../store/memory.js';
import {
  FIXTURE_GOAL_ID,
  FIXTURE_LANDING_PAGE_URL,
  FIXTURE_PROVIDER_POST_ID,
  FIXTURE_RESEARCH_ACCEPTANCE,
  FIXTURE_TRACE_ID,
  FIXTURE_USER_ID,
  FIXTURE_WORKSPACE,
} from '../testing/config.js';
import type { CampaignActionRequest } from '../types/http.js';
import type { AdsBillingClaim } from '../types/preflight.js';
import { executeCampaignAction } from './execute.js';

function fakeClock() {
  return new SystemClock();
}

const CALLER: VerifiedCaller = {
  subject: 'gateway',
  issuer: 'proba-gateway',
  workspaceId: FIXTURE_WORKSPACE,
  jti: 'jti-1',
  keyId: 'k1',
  expiresAt: new Date('2099-01-01T00:00:00Z'),
};

function makeProvider(options: { refuseCreate?: boolean; delayMs?: number; seen?: ProviderCommand[] } = {}): ProviderAdapter {
  let seq = 1;
  return {
    name: 'reddit',
    configured: true,
    async mutate(command: ProviderCommand): Promise<ProviderOutcome> {
      options.seen?.push(command);
      if (options.delayMs) {
        await new Promise((r) => setTimeout(r, options.delayMs));
      }
      if (options.refuseCreate) {
        return { kind: 'refused', code: 'provider_refused', message: 'Simulated provider refusal' };
      }
      return {
        kind: 'success',
        mapping: {
          provider: command.platform,
          providerAccountId: 'act_1',
          providerCampaignId: `cmp_${seq++}`,
          providerAdGroupId: `grp_${seq}`,
          providerAdId: `ad_${seq}`,
          launchKind: 'deliverable_ad',
          deliverableAd: true,
          clickUrlPushed: true,
        },
      };
    },
    async connectionState() {
      return { state: 'ready' };
    },
    async billingClaim(): Promise<AdsBillingClaim> {
      return {
        kind: 'verified',
        eligible: true,
        mode: 'billing_eligibility',
        asOf: '2026-11-21T20:00:00.000Z',
        source: 'ads_domain',
      };
    },
    async permissionState() {
      return { state: 'ready' as const };
    },
    async fetchCampaignMetrics() {
      return { kind: 'ok' as const, observations: [], quarantined: [], pages: 1 };
    },
  };
}

const ONE_DAY = (() => {
  const start = new Date(Date.now() + 60_000);
  return { start: start.toISOString(), end: new Date(start.getTime() + 86_400_000).toISOString() };
})();

function createRequest(overrides: Partial<CampaignActionRequest> = {}): CampaignActionRequest {
  return {
    workspaceId: FIXTURE_WORKSPACE,
    userId: FIXTURE_USER_ID,
    goalId: FIXTURE_GOAL_ID,
    verb: 'ads.create_campaign',
    traceId: FIXTURE_TRACE_ID,
    args: {
      name: 'Ledger Test',
      landingPageUrl: FIXTURE_LANDING_PAGE_URL,
      dailyBudget: 30,
      currency: 'USD',
      platform: 'reddit',
      providerPostId: FIXTURE_PROVIDER_POST_ID,
      researchAcceptance: FIXTURE_RESEARCH_ACCEPTANCE,
      // One-day campaigns: lifetime allocation = dailyBudget (spend-bounds.ts derives cap = daily x days).
      schedule: { startTime: ONE_DAY.start, endTime: ONE_DAY.end },
    },
    ...overrides,
  };
}

describe('G1 invariant: execute never sends an uncapped or open-ended create to a provider', () => {
  it('derives lifetimeBudget and an end date when the caller sends neither', async () => {
    const store = new MemoryStore();
    await store.withTransaction(async (tx) => {
      await tx.upsertAccount({ workspaceId: FIXTURE_WORKSPACE, platform: 'reddit', accountId: 'act_1', status: 'ready' });
    });
    const seen: ProviderCommand[] = [];
    const deps = {
      config: loadConfig({ NODE_ENV: 'test', AUDIT_PUBLISHER: 'log', ADS_MAX_DAILY_BUDGET: '50' }),
      store,
      provider: makeProvider({ seen }),
      clock: fakeClock(),
      researchAcceptance: { verify: () => ({ ok: true as const, mode: 'fixture' as const }) },
    };
    const req = createRequest();
    const { schedule: _s, ...noSchedule } = req.args as Record<string, unknown>;
    const r = await executeCampaignAction(deps, { ...req, args: { ...noSchedule, dailyBudget: 4 } }, CALLER, 'sb1');
    expect(r.ok).toBe(true);
    expect(seen).toHaveLength(1);
    const sent = seen[0]!.args;
    expect(sent.lifetimeBudget).toBe(28);
    expect(sent.schedule?.endTime).toBeTruthy();
    expect(new Date(sent.schedule!.endTime!).getTime()).toBeGreaterThan(Date.now());
  });

  it('refuses an end date in the past before any provider call', async () => {
    const store = new MemoryStore();
    const seen: ProviderCommand[] = [];
    const deps = {
      config: loadConfig({ NODE_ENV: 'test', AUDIT_PUBLISHER: 'log', ADS_MAX_DAILY_BUDGET: '50' }),
      store,
      provider: makeProvider({ seen }),
      clock: fakeClock(),
      researchAcceptance: { verify: () => ({ ok: true as const, mode: 'fixture' as const }) },
    };
    const req = createRequest();
    await expect(
      executeCampaignAction(
        deps,
        { ...req, args: { ...req.args, schedule: { startTime: '2020-01-01T00:00:00Z', endTime: '2020-01-02T00:00:00Z' } } },
        CALLER,
        'sb2'
      )
    ).rejects.toThrow(/future/);
    expect(seen).toHaveLength(0);
  });

  it('filters actual-spend guards by currency and rejects mixed-currency untagged queries', async () => {
    const store = new MemoryStore();
    await store.withTransaction(async (tx) => {
      await tx.upsertAccount({ workspaceId: FIXTURE_WORKSPACE, platform: 'reddit', accountId: 'act_1', status: 'ready' });
    });
    const today = new Date().toISOString().slice(0, 10);
    await store.upsertCampaignDailySpend([
      {
        workspaceId: FIXTURE_WORKSPACE,
        goalId: FIXTURE_GOAL_ID,
        probaCampaignId: '22222222-2222-4222-8222-222222222222',
        platform: 'meta',
        spendDate: today,
        spend: 500,
        impressions: 1000,
        clicks: 20,
        conversions: 0,
        currency: 'GBP',
      },
    ]);

    const deps = {
      config: loadConfig({
        NODE_ENV: 'test',
        AUDIT_PUBLISHER: 'log',
        ADS_MAX_DAILY_BUDGET: '50',
        ADS_GOAL_LIFETIME_CAP: '100',
        ADS_MAX_MONTHLY_SPEND: '200',
      }),
      store,
      provider: makeProvider(),
      clock: fakeClock(),
      researchAcceptance: { verify: () => ({ ok: true as const, mode: 'fixture' as const }) },
    };
    const req = createRequest({ args: { ...createRequest().args, dailyBudget: 5, currency: 'USD' } });
    const res = await executeCampaignAction(deps, req, CALLER, 'curr-safe-1');
    // 500 GBP spend must not block a 5 USD campaign under 100 USD caps.
    expect(res.ok).toBe(true);

    // Calling store queries without currency when both GBP and USD exist throws currency_mismatch.
    await store.upsertCampaignDailySpend([
      {
        workspaceId: FIXTURE_WORKSPACE,
        goalId: FIXTURE_GOAL_ID,
        probaCampaignId: '33333333-3333-4333-8333-333333333333',
        platform: 'reddit',
        spendDate: today,
        spend: 10,
        impressions: 100,
        clicks: 1,
        conversions: 0,
        currency: 'USD',
      },
    ]);
    await expect(
      store.withTransaction((tx) => tx.getGoalActualSpend!(FIXTURE_WORKSPACE, FIXTURE_GOAL_ID))
    ).rejects.toMatchObject({ code: 'currency_mismatch' });
    await expect(
      store.withTransaction((tx) => tx.getWorkspaceMonthSpend!(FIXTURE_WORKSPACE, `${today.slice(0, 7)}-01`))
    ).rejects.toMatchObject({ code: 'currency_mismatch' });
    await expect(store.listGoalActualSpends(FIXTURE_WORKSPACE, [FIXTURE_GOAL_ID])).rejects.toMatchObject({
      code: 'currency_mismatch',
    });
  });
});
