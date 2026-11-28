import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SystemClock } from '../ports/clock.js';
import { FakeProvider, eligibleBillingClaim } from '../providers/fake.js';
import { MemoryStore } from '../store/memory.js';
import {
  testConfig,
  FIXTURE_GOAL_ID,
  FIXTURE_LANDING_PAGE_URL,
  FIXTURE_PROVIDER_POST_ID,
  FIXTURE_RESEARCH_ACCEPTANCE,
  FIXTURE_TRACE_ID,
  FIXTURE_USER_ID,
  FIXTURE_WORKSPACE,
} from '../testing/config.js';
import type { CampaignActionRequest } from '../types/http.js';
import { executeCampaignAction } from './execute.js';

const caller = () => ({ issuer: 'proba-gateway', subject: 'gateway', jti: randomUUID(), keyId: 'k', expiresAt: new Date(Date.now() + 60_000) });

async function setup(goalDailyCap: number) {
  const fake = new FakeProvider();
  fake.billing = eligibleBillingClaim();
  const store = new MemoryStore();
  await store.withTransaction(async (tx) => {
    await tx.upsertAccount({ workspaceId: FIXTURE_WORKSPACE, platform: 'reddit', accountId: fake.accountId, status: 'ready' });
    await tx.setGoalBudgetCaps(FIXTURE_WORKSPACE, FIXTURE_GOAL_ID, { goalLifetimeCapUsd: 1000, goalDailyCapUsd: goalDailyCap, maxLivePerGoal: 3 });
  });
  const deps = { config: testConfig(), store, provider: fake, clock: new SystemClock() };
  const run = (verb: CampaignActionRequest['verb'], args: Record<string, unknown>) =>
    executeCampaignAction(
      deps,
      { traceId: FIXTURE_TRACE_ID, workspaceId: FIXTURE_WORKSPACE, userId: FIXTURE_USER_ID, goalId: FIXTURE_GOAL_ID, verb, args } as CampaignActionRequest,
      caller(),
      randomUUID()
    );
  const create = async (dailyBudget: number) => {
    const r = await run('ads.create_campaign', {
      name: 'cell',
      landingPageUrl: FIXTURE_LANDING_PAGE_URL,
      dailyBudget,
      currency: 'USD',
      platform: 'reddit',
      providerPostId: FIXTURE_PROVIDER_POST_ID,
      researchAcceptance: FIXTURE_RESEARCH_ACCEPTANCE,
    });
    expect(r.ok).toBe(true);
    return (r as { ok: true; data: { probaCampaignId: string } }).data.probaCampaignId;
  };
  const goalDaily = async () =>
    (await Promise.all([...store.campaigns.values()].map((c) => store.withTransaction((tx) => tx.campaignReservedDaily(FIXTURE_WORKSPACE, c.probaCampaignId))))).reduce((a, b) => a + b, 0);
  return { run, create, goalDaily, store };
}

describe('G1 invariant: the goal ledger frees daily allocation on a confirmed cut or pause, never above the caps', () => {
  it('a cut frees exactly the difference, so a raise elsewhere fits; one more is refused', async () => {
    const { run, create, goalDaily } = await setup(12);
    const a = await create(6);
    const b = await create(6);
    const before = await run('ads.update_campaign', { probaCampaignId: b, dailyBudget: 7 });
    expect(before.ok).toBe(false);
    expect((await run('ads.update_campaign', { probaCampaignId: a, dailyBudget: 5 })).ok).toBe(true);
    expect(await goalDaily()).toBe(11);
    expect((await run('ads.update_campaign', { probaCampaignId: b, dailyBudget: 7 })).ok).toBe(true);
    expect(await goalDaily()).toBe(12);
    expect((await run('ads.update_campaign', { probaCampaignId: b, dailyBudget: 8 })).ok).toBe(false);
  });

  it('a pause frees the daily allocation; resuming re-reserves it under the same caps and is refused when that would exceed them', async () => {
    const { run, create, goalDaily } = await setup(12);
    const a = await create(6);
    const b = await create(6);
    expect((await run('ads.pause_campaign', { probaCampaignId: a })).ok).toBe(true);
    expect(await goalDaily()).toBe(6);
    expect((await run('ads.pause_campaign', { probaCampaignId: a })).ok).toBe(true);
    expect(await goalDaily()).toBe(6); // a second pause frees nothing more
    expect((await run('ads.update_campaign', { probaCampaignId: b, dailyBudget: 12 })).ok).toBe(true);
    const resumed = await run('ads.resume_campaign', { probaCampaignId: a });
    expect(resumed.ok).toBe(false);
    expect(await goalDaily()).toBe(12);
    expect((await run('ads.update_campaign', { probaCampaignId: b, dailyBudget: 6 })).ok).toBe(true);
    expect((await run('ads.resume_campaign', { probaCampaignId: a })).ok).toBe(true);
    expect(await goalDaily()).toBe(12);
  });

  it('a raise never frees anything and a refused raise reserves nothing', async () => {
    const { run, create, goalDaily } = await setup(10);
    const a = await create(5);
    expect((await run('ads.update_campaign', { probaCampaignId: a, dailyBudget: 11 })).ok).toBe(false);
    expect(await goalDaily()).toBe(5);
  });
});

describe('G1 invariant: the operator lifetime total tightens the goal ledger cap', () => {
  it('a create whose lifetime would exceed the operator total is refused, even when the workspace env cap is higher', async () => {
    const fake = new FakeProvider();
    fake.billing = eligibleBillingClaim();
    const store = new MemoryStore();
    await store.withTransaction(async (tx) => {
      await tx.upsertAccount({ workspaceId: FIXTURE_WORKSPACE, platform: 'reddit', accountId: fake.accountId, status: 'ready' });
      await tx.setGoalBudgetCaps(FIXTURE_WORKSPACE, FIXTURE_GOAL_ID, { goalLifetimeCapUsd: 70, goalDailyCapUsd: 10, maxLivePerGoal: 3 });
    });
    const deps = { config: testConfig(), store, provider: fake, clock: new SystemClock() };
    const body = (lifetimeCap: number, dailyBudget: number, lifetimeBudget: number): CampaignActionRequest =>
      ({
        traceId: FIXTURE_TRACE_ID,
        workspaceId: FIXTURE_WORKSPACE,
        userId: FIXTURE_USER_ID,
        goalId: FIXTURE_GOAL_ID,
        verb: 'ads.create_campaign',
        goalLifetimeCap: lifetimeCap,
        goalDailyCap: dailyBudget,
        args: {
          name: 'cell',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          dailyBudget,
          lifetimeBudget,
          currency: 'USD',
          platform: 'reddit',
          providerPostId: FIXTURE_PROVIDER_POST_ID,
          researchAcceptance: FIXTURE_RESEARCH_ACCEPTANCE,
        },
      }) as CampaignActionRequest;
    const over = await executeCampaignAction(deps, body(10, 5, 35), caller(), randomUUID());
    expect(over.ok).toBe(false);
    const ok = await executeCampaignAction(deps, body(10, 1.42, 10), caller(), randomUUID());
    expect(ok.ok).toBe(true);
  });
});

