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

function makeProvider(options: { refuseCreate?: boolean; delayMs?: number } = {}): ProviderAdapter {
  let seq = 1;
  return {
    name: 'reddit',
    configured: true,
    async mutate(command: ProviderCommand): Promise<ProviderOutcome> {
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

describe('H1-02 transactional budget ledger', () => {
  it('refuses creates exceeding goal lifetime, goal daily, or account daily, and releases on provider refusal', async () => {
    const store = new MemoryStore();
    await store.withTransaction(async (tx) => {
      await tx.upsertAccount({
        workspaceId: FIXTURE_WORKSPACE,
        platform: 'reddit',
        accountId: 'act_1',
        status: 'ready',
      });
      await tx.setGoalBudgetCaps(FIXTURE_WORKSPACE, FIXTURE_GOAL_ID, {
        goalLifetimeCapUsd: 60,
        goalDailyCapUsd: 40,
        maxLivePerGoal: 2,
      });
    });

    const config = loadConfig({
      NODE_ENV: 'test',
      AUDIT_PUBLISHER: 'log',
      ADS_MAX_DAILY_BUDGET: '50',
      // Deployment ceilings above the stored goal caps so the stored caps are what bind here.
      ADS_GOAL_LIFETIME_CAP: '1000',
      ADS_GOAL_DAILY_CAP: '100',
      ADS_MAX_LIVE_PER_GOAL: '10',
    });

    const deps = {
      config,
      store,
      provider: makeProvider(),
      clock: fakeClock(),
      researchAcceptance: { verify: () => ({ ok: true as const, mode: 'fixture' as const }) },
    };

    // 1. Create 1st campaign ($30/day) -> succeeds
    const r1 = await executeCampaignAction(deps, createRequest(), CALLER, 'k1');
    expect(r1.ok).toBe(true);

    // 2. Create 2nd campaign ($25/day) -> exceeds goal daily cap (30 + 25 > 40)
    const r2 = await executeCampaignAction(
      deps,
      createRequest({ args: { ...createRequest().args, dailyBudget: 25 } }),
      CALLER,
      'k2'
    );
    expect(r2).toMatchObject({ ok: false, code: 'goal_daily_cap_exceeded' });

    // 3. Raise daily cap to 100 while keeping lifetime cap 60; $35/day exceeds goal lifetime cap (30 + 35 > 60)
    await store.withTransaction((tx) =>
      tx.setGoalBudgetCaps(FIXTURE_WORKSPACE, FIXTURE_GOAL_ID, {
        goalLifetimeCapUsd: 60,
        goalDailyCapUsd: 100,
        maxLivePerGoal: 2,
      })
    );
    const r3 = await executeCampaignAction(
      deps,
      createRequest({ args: { ...createRequest().args, dailyBudget: 35 } }),
      CALLER,
      'k3'
    );
    expect(r3).toMatchObject({ ok: false, code: 'goal_lifetime_cap_exceeded' });

    // 4. Provider refusal releases reservation so subsequent create fits
    const refusingDeps = { ...deps, provider: makeProvider({ refuseCreate: true }) };
    const r4 = await executeCampaignAction(
      refusingDeps,
      createRequest({ args: { ...createRequest().args, dailyBudget: 10 } }),
      CALLER,
      'k4'
    );
    expect(r4).toMatchObject({ ok: false, code: 'provider_refused' });

    // 5. Subsequent create ($10/day) still succeeds (because k4 was released)
    const r5 = await executeCampaignAction(
      deps,
      createRequest({ args: { ...createRequest().args, dailyBudget: 10 } }),
      CALLER,
      'k5'
    );
    expect(r5.ok).toBe(true);

    // 6. Another goal requesting $15/day -> exceeds account daily cap (30 + 10 + 15 > 50)
    const rAccount = await executeCampaignAction(
      deps,
      createRequest({
        goalId: '22222222-2222-4222-8222-222222222222',
        args: { ...createRequest().args, dailyBudget: 15 },
      }),
      CALLER,
      'k_acct'
    );
    expect(rAccount).toMatchObject({ ok: false, code: 'account_daily_cap_exceeded' });

    // 7. A third live campaign is allowed when the goal money caps have room (no per-goal campaign-count cap).
    await store.withTransaction((tx) =>
      tx.setGoalBudgetCaps(FIXTURE_WORKSPACE, FIXTURE_GOAL_ID, {
        goalLifetimeCapUsd: 500,
        goalDailyCapUsd: 500,
        maxLivePerGoal: 2,
      })
    );
    const r6 = await executeCampaignAction(
      deps,
      createRequest({ args: { ...createRequest().args, dailyBudget: 5 } }),
      CALLER,
      'k6'
    );
    expect(r6.ok).toBe(true);
  });

  it('allows exactly one of two concurrent creates for the same goal when only one fits', async () => {
    const store = new MemoryStore();
    const concurrentGoalId = '33333333-3333-4333-8333-333333333333';
    await store.withTransaction(async (tx) => {
      await tx.upsertAccount({
        workspaceId: FIXTURE_WORKSPACE,
        platform: 'reddit',
        accountId: 'act_1',
        status: 'ready',
      });
      await tx.setGoalBudgetCaps(FIXTURE_WORKSPACE, concurrentGoalId, {
        goalLifetimeCapUsd: 50,
        goalDailyCapUsd: 50,
        maxLivePerGoal: 10,
      });
    });

    const config = loadConfig({
      NODE_ENV: 'test',
      AUDIT_PUBLISHER: 'log',
      ADS_MAX_DAILY_BUDGET: '100',
      ADS_GOAL_LIFETIME_CAP: '1000',
      ADS_GOAL_DAILY_CAP: '100',
      ADS_MAX_LIVE_PER_GOAL: '10',
    });
    const deps = {
      config,
      store,
      provider: makeProvider({ delayMs: 20 }),
      clock: fakeClock(),
      researchAcceptance: { verify: () => ({ ok: true as const, mode: 'fixture' as const }) },
    };

    const [a, b] = await Promise.all([
      executeCampaignAction(deps, createRequest({ goalId: concurrentGoalId }), CALLER, 'conc-1'),
      executeCampaignAction(deps, createRequest({ goalId: concurrentGoalId }), CALLER, 'conc-2'),
    ]);

    const successes = [a, b].filter((r) => r.ok);
    const failures = [a, b].filter((r) => !r.ok);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ ok: false, code: 'goal_lifetime_cap_exceeded' });
  });
});

describe('G1 invariant: the ledger fails closed', () => {
  const deps = (store: MemoryStore, env: Record<string, string> = {}) => ({
    config: loadConfig({ NODE_ENV: 'test', AUDIT_PUBLISHER: 'log', ...env }),
    store,
    provider: makeProvider(),
    clock: fakeClock(),
    researchAcceptance: { verify: () => ({ ok: true as const, mode: 'fixture' as const }) },
  });
  const seed = async (store: MemoryStore) =>
    store.withTransaction(async (tx) => {
      await tx.upsertAccount({ workspaceId: FIXTURE_WORKSPACE, platform: 'reddit', accountId: 'act_1', status: 'ready' });
    });

  it('enforces the default money caps (150 lifetime / 20 daily) when no goal caps or deployment caps are set', async () => {
    const store = new MemoryStore();
    await seed(store);
    const d = deps(store);
    const over = await executeCampaignAction(d, createRequest({ args: { ...createRequest().args, dailyBudget: 25 } }), CALLER, 'fc1');
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.code).toMatch(/cap_exceeded/);
    const results = [];
    for (let i = 0; i < 5; i++) {
      results.push(await executeCampaignAction(d, createRequest({ args: { ...createRequest().args, dailyBudget: 5 } }), CALLER, `fc-live-${i}`));
    }
    // Default daily cap is 20, so four £5 cells fit; campaign count is not capped at 3.
    expect(results.filter((r) => r.ok)).toHaveLength(4);
    const denied = results.filter((r) => !r.ok);
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ ok: false, code: 'goal_daily_cap_exceeded' });
  });

  it('property: no sequence of creates reserves more than the goal lifetime or daily cap', async () => {
    const store = new MemoryStore();
    await seed(store);
    const d = deps(store, { ADS_GOAL_LIFETIME_CAP: '40', ADS_GOAL_DAILY_CAP: '15', ADS_MAX_LIVE_PER_GOAL: '50', ADS_MAX_DAILY_BUDGET: '1000' });
    let reservedDaily = 0;
    const budgets = [7, 3, 9, 1, 4, 6, 2, 8, 5, 3, 1, 1];
    for (let i = 0; i < budgets.length; i++) {
      const r = await executeCampaignAction(d, createRequest({ args: { ...createRequest().args, dailyBudget: budgets[i] } }), CALLER, `p-${i}`);
      if (r.ok) reservedDaily += budgets[i]!;
      expect(reservedDaily).toBeLessThanOrEqual(15);
    }
    expect(reservedDaily).toBeGreaterThan(0);
  });

  it('refuses a create in a different currency than live reservations in the workspace', async () => {
    const store = new MemoryStore();
    await seed(store);
    const d = deps(store);
    expect((await executeCampaignAction(d, createRequest({ args: { ...createRequest().args, dailyBudget: 5, currency: 'GBP' } }), CALLER, 'cur1')).ok).toBe(true);
    const mixed = await executeCampaignAction(d, createRequest({ args: { ...createRequest().args, dailyBudget: 5, currency: 'USD' } }), CALLER, 'cur2');
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) expect(mixed.code).toBe('currency_mismatch');
  });
});
