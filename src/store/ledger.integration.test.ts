import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import { PostgresStore } from './postgres.js';

describe.skipIf(!process.env.ADS_TEST_DATABASE_URL && !process.env.DATABASE_URL)('G1 ledger concurrency [real-pg]', () => {
  const url = (process.env.ADS_TEST_DATABASE_URL ?? process.env.DATABASE_URL)!;
  let pool: pg.Pool;
  let store: PostgresStore;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 12 });
    await runMigrations(pool, 'ads');
    store = new PostgresStore(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  it('concurrent reservations for one goal never exceed the lifetime cap', async () => {
    const workspaceId = `ws-${randomUUID()}`;
    const goalId = randomUUID();
    const caps = { goalLifetimeCapUsd: 50, goalDailyCapUsd: 50, accountDailyCapUsd: 50, maxLivePerGoal: 10 };
    const attempts = Array.from({ length: 10 }, (_, i) =>
      store.withTransaction((tx) =>
        tx.reserveGoalBudget({
          workspaceId,
          goalId,
          campaignId: randomUUID(),
          platform: 'meta',
          idempotencyKey: `conc-${i}`,
          lifetimeAllocationUsd: 20,
          dailyAllocationUsd: 4,
          currency: 'GBP',
          nowIso: new Date().toISOString(),
          isNewLiveCampaign: true,
          caps,
        })
      )
    );
    const results = await Promise.all(attempts);
    const ok = results.filter((r) => r.ok);
    expect(ok).toHaveLength(2); // 2 x 20 = 40 <= 50; a third would be 60
    const sum = await pool.query<{ s: string }>(
      `SELECT COALESCE(SUM(amount_usd),0) AS s FROM ads.budget_ledger WHERE workspace_id = $1 AND kind = 'reserve'`,
      [workspaceId]
    );
    expect(Number(sum.rows[0]!.s)).toBeLessThanOrEqual(50);
  });
  it('a freed daily allocation is idempotent, counts against the goal, and leaves lifetime reserved', async () => {
    const workspaceId = `ws-${randomUUID()}`;
    const goalId = randomUUID();
    const campaignId = randomUUID();
    const caps = { goalLifetimeCapUsd: 100, goalDailyCapUsd: 10, accountDailyCapUsd: 10, maxLivePerGoal: 3 };
    const now = new Date().toISOString();
    const reserve = (key: string, campaign: string, daily: number, lifetime: number) =>
      store.withTransaction((tx) =>
        tx.reserveGoalBudget({ workspaceId, goalId, campaignId: campaign, platform: 'meta', idempotencyKey: key, lifetimeAllocationUsd: lifetime, dailyAllocationUsd: daily, currency: 'GBP', nowIso: now, isNewLiveCampaign: true, caps })
      );
    expect((await reserve('a', campaignId, 10, 70)).ok).toBe(true);
    expect((await reserve('b', randomUUID(), 5, 5)).ok).toBe(false);
    for (let i = 0; i < 2; i++) {
      await store.withTransaction((tx) =>
        tx.freeGoalDaily({ workspaceId, goalId, campaignId, platform: 'meta', idempotencyKey: 'cut-1', dailyFreeUsd: 5, currency: 'GBP', nowIso: now })
      );
    }
    expect(await store.withTransaction((tx) => tx.campaignReservedDaily(workspaceId, campaignId))).toBe(5);
    expect((await reserve('c', randomUUID(), 5, 5)).ok).toBe(true);
    expect((await reserve('d', randomUUID(), 1, 1)).ok).toBe(false);
    const life = await pool.query<{ s: string }>(
      `SELECT COALESCE(SUM(amount_usd),0) AS s FROM ads.budget_ledger WHERE workspace_id = $1 AND campaign_id = $2 AND kind = 'reserve'`,
      [workspaceId, campaignId]
    );
    expect(Number(life.rows[0]!.s)).toBe(70);
  });
});
