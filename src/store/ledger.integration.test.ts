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
});
