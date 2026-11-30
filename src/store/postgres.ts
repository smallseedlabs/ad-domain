import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { DomainRefusedError } from '../errors.js';
import type { AuditEvent } from '../protocol.js';
import type { AdPlatform } from '../types/http.js';
import { evaluateLedgerReservation } from '../domain/ledger.js';
import type {
  AdsStore,
  AdsTx,
  CampaignDailySpendRecord,
  CampaignRecord,
  ClaimExisting,
  ClaimNew,
  CommandRecord,
  CommandStatus,
  ProviderAccountRecord,
} from './port.js';

import { METRICS_SYNC_STATUSES } from './port.js';

pg.types.setTypeParser(20, (val) => parseInt(val, 10));
pg.types.setTypeParser(1700, (val) => Number(val));

type Queryable = Pick<pg.PoolClient, 'query'>;

function asCommand(row: pg.QueryResultRow): CommandRecord {
  return {
    workspaceId: String(row.workspace_id),
    idempotencyKey: String(row.idempotency_key),
    fingerprint: String(row.fingerprint),
    verb: String(row.verb),
    request: row.request,
    status: row.status as CommandStatus,
    result: (row.result as CommandRecord['result']) ?? null,
    campaignId: row.campaign_id ? String(row.campaign_id) : null,
  };
}

function asCampaign(row: pg.QueryResultRow): CampaignRecord {
  return {
    workspaceId: String(row.workspace_id),
    probaCampaignId: String(row.proba_campaign_id),
    userId: String(row.user_id),
    goalId: row.goal_id ? String(row.goal_id) : undefined,
    name: String(row.name),
    landingPageUrl: String(row.landing_page_url),
    dailyBudget: Number(row.daily_budget),
    currency: String(row.currency),
    platform: row.platform as AdPlatform,
    status: row.status,
    version: Number(row.version),
    lockCommandKey: row.lock_command_key ? String(row.lock_command_key) : null,
    provider: row.provider ? (row.provider as AdPlatform) : undefined,
    providerAccountId: row.provider_account_id ? String(row.provider_account_id) : undefined,
    providerCampaignId: row.provider_campaign_id ? String(row.provider_campaign_id) : undefined,
    providerAdGroupId: row.provider_ad_group_id ? String(row.provider_ad_group_id) : undefined,
    providerAdId: row.provider_ad_id ? String(row.provider_ad_id) : undefined,
    reconcile: (row.reconcile as Record<string, unknown> | null) ?? null,
    ...(typeof row.in_learning === 'boolean' ? { inLearning: row.in_learning } : {}),
  };
}

function txImpl(client: Queryable): AdsTx {
  return {
    async claimCommand(input) {
      const inserted = await client.query(
        `INSERT INTO ads.commands (workspace_id, idempotency_key, fingerprint, verb, request, status)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'pending')
         ON CONFLICT (workspace_id, idempotency_key) DO NOTHING
         RETURNING *`,
        [input.workspaceId, input.idempotencyKey, input.fingerprint, input.verb, JSON.stringify(input.request)]
      );
      if (inserted.rows[0]) {
        return { kind: 'claimed', record: asCommand(inserted.rows[0]) } satisfies ClaimNew;
      }
      const existing = await client.query(
        `SELECT * FROM ads.commands WHERE workspace_id = $1 AND idempotency_key = $2 FOR UPDATE`,
        [input.workspaceId, input.idempotencyKey]
      );
      return { kind: 'existing', record: asCommand(existing.rows[0]) } satisfies ClaimExisting;
    },
    async completeCommand(input) {
      await client.query(
        `UPDATE ads.commands
         SET status = $3, result = $4::jsonb, campaign_id = COALESCE($5::uuid, campaign_id), updated_at = now()
         WHERE workspace_id = $1 AND idempotency_key = $2`,
        [input.workspaceId, input.idempotencyKey, input.status, JSON.stringify(input.result), input.campaignId ?? null]
      );
    },
    async markInFlight(workspaceId, idempotencyKey, campaignId) {
      await client.query(
        `UPDATE ads.commands SET status = 'in_flight', campaign_id = $3::uuid, updated_at = now()
         WHERE workspace_id = $1 AND idempotency_key = $2`,
        [workspaceId, idempotencyKey, campaignId]
      );
    },
    async getCampaign(workspaceId, probaCampaignId) {
      const result = await client.query(`SELECT * FROM ads.campaigns WHERE workspace_id = $1 AND proba_campaign_id = $2::uuid`, [
        workspaceId,
        probaCampaignId,
      ]);
      return result.rows[0] ? asCampaign(result.rows[0]) : undefined;
    },
    async insertCampaign(row) {
      await client.query(
        `INSERT INTO ads.campaigns (
           workspace_id, proba_campaign_id, user_id, goal_id, name, landing_page_url, daily_budget, currency,
           platform, status, version, lock_command_key, provider, provider_account_id, provider_campaign_id,
           provider_ad_group_id, provider_ad_id, reconcile
         ) VALUES ($1,$2::uuid,$3::uuid,$4::uuid,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb)`,
        [
          row.workspaceId,
          row.probaCampaignId,
          row.userId,
          row.goalId ?? null,
          row.name,
          row.landingPageUrl,
          row.dailyBudget,
          row.currency,
          row.platform,
          row.status,
          row.version,
          row.lockCommandKey ?? null,
          row.provider ?? null,
          row.providerAccountId ?? null,
          row.providerCampaignId ?? null,
          row.providerAdGroupId ?? null,
          row.providerAdId ?? null,
          row.reconcile ? JSON.stringify(row.reconcile) : null,
        ]
      );
    },
    async updateCampaignCas(workspaceId, probaCampaignId, expectedVersion, patch) {
      const result = await client.query(
        `UPDATE ads.campaigns SET
           name = COALESCE($4, name),
           landing_page_url = COALESCE($5, landing_page_url),
           daily_budget = COALESCE($6, daily_budget),
           status = COALESCE($7, status),
           lock_command_key = $8,
           provider = COALESCE($9, provider),
           provider_account_id = COALESCE($10, provider_account_id),
           provider_campaign_id = COALESCE($11, provider_campaign_id),
           provider_ad_group_id = COALESCE($12, provider_ad_group_id),
           provider_ad_id = COALESCE($13, provider_ad_id),
           reconcile = COALESCE($14::jsonb, reconcile),
           version = version + 1,
           updated_at = now()
         WHERE workspace_id = $1 AND proba_campaign_id = $2::uuid AND version = $3
         RETURNING *`,
        [
          workspaceId,
          probaCampaignId,
          expectedVersion,
          patch.name ?? null,
          patch.landingPageUrl ?? null,
          patch.dailyBudget ?? null,
          patch.status ?? null,
          patch.lockCommandKey === undefined ? null : patch.lockCommandKey,
          patch.provider ?? null,
          patch.providerAccountId ?? null,
          patch.providerCampaignId ?? null,
          patch.providerAdGroupId ?? null,
          patch.providerAdId ?? null,
          patch.reconcile ? JSON.stringify(patch.reconcile) : null,
        ]
      );
      return result.rows[0] ? asCampaign(result.rows[0]) : undefined;
    },
    async lockCampaign(workspaceId, probaCampaignId) {
      const result = await client.query(
        `SELECT * FROM ads.campaigns WHERE workspace_id = $1 AND proba_campaign_id = $2::uuid FOR UPDATE`,
        [workspaceId, probaCampaignId]
      );
      return result.rows[0] ? asCampaign(result.rows[0]) : undefined;
    },
    async listAccounts(workspaceId, platform) {
      const result = await client.query(
        `SELECT * FROM ads.provider_accounts WHERE workspace_id = $1 AND platform = $2`,
        [workspaceId, platform]
      );
      return result.rows.map(
        (row): ProviderAccountRecord => ({
          workspaceId: String(row.workspace_id),
          platform: row.platform as AdPlatform,
          accountId: String(row.account_id),
          status: row.status,
        })
      );
    },
    async upsertAccount(row) {
      await client.query(
        `INSERT INTO ads.provider_accounts (workspace_id, platform, account_id, status)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (workspace_id, platform, account_id) DO UPDATE SET status = EXCLUDED.status`,
        [row.workspaceId, row.platform, row.accountId, row.status]
      );
    },
    async enqueueAudit(event) {
      await client.query(
        `INSERT INTO ads.audit_outbox (event_id, payload) VALUES ($1::uuid, $2::jsonb) ON CONFLICT (event_id) DO NOTHING`,
        [event.eventId, JSON.stringify(event)]
      );
    },
    async setGoalBudgetCaps(workspaceId, goalId, caps) {
      await client.query(
        `INSERT INTO ads.goal_budget_caps (workspace_id, goal_id, lifetime_cap_usd, daily_cap_usd, max_live_campaigns, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (workspace_id, goal_id) DO UPDATE SET
           lifetime_cap_usd = EXCLUDED.lifetime_cap_usd,
           daily_cap_usd = EXCLUDED.daily_cap_usd,
           max_live_campaigns = EXCLUDED.max_live_campaigns,
           updated_at = now()`,
        [workspaceId, goalId, caps.goalLifetimeCapUsd, caps.goalDailyCapUsd, caps.maxLivePerGoal]
      );
    },
    async getGoalBudgetCaps(workspaceId, goalId) {
      const res = await client.query(
        `SELECT lifetime_cap_usd, daily_cap_usd, max_live_campaigns
         FROM ads.goal_budget_caps
         WHERE workspace_id = $1 AND goal_id = $2`,
        [workspaceId, goalId]
      );
      const row = res.rows[0];
      if (!row) return undefined;
      return {
        goalLifetimeCapUsd: Number(row.lifetime_cap_usd),
        goalDailyCapUsd: Number(row.daily_cap_usd),
        maxLivePerGoal: Number(row.max_live_campaigns),
      };
    },
    async reserveGoalBudget(input) {
      // Serialize concurrent budget reservations across the workspace in this transaction.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [input.workspaceId]);

      const existing = await client.query<{ id: string }>(
        `SELECT id FROM ads.budget_ledger
         WHERE workspace_id = $1 AND idempotency_key = $2 AND kind = 'reserve'`,
        [input.workspaceId, input.idempotencyKey]
      );
      if (existing.rows[0]) {
        return { ok: true, entryId: String(existing.rows[0].id) };
      }

      const totals = await client.query<{
        goal_lifetime: number;
        goal_daily: number;
        account_daily: number;
        goal_live_count: number;
        other_currency: number;
      }>(
        `WITH active_reserves AS (
           SELECT r.*, c.status AS campaign_status
           FROM ads.budget_ledger r
           LEFT JOIN ads.campaigns c
             ON c.workspace_id = r.workspace_id AND c.proba_campaign_id::text = r.campaign_id
           WHERE r.workspace_id = $1
             AND r.kind = 'reserve'
             AND NOT EXISTS (
               SELECT 1 FROM ads.budget_ledger rel
               WHERE rel.workspace_id = r.workspace_id
                 AND rel.kind = 'release'
                 AND rel.idempotency_key = r.idempotency_key || ':release'
             )
         )
         SELECT
           COALESCE(SUM(CASE WHEN goal_id = $2 THEN amount_usd ELSE 0 END), 0) AS goal_lifetime,
           COALESCE(SUM(CASE WHEN goal_id = $2 AND COALESCE(campaign_status, 'active') NOT IN ('paused', 'failed') THEN daily_allocation_usd ELSE 0 END), 0) AS goal_daily,
           COALESCE(SUM(CASE WHEN COALESCE(campaign_status, 'active') NOT IN ('paused', 'failed') THEN daily_allocation_usd ELSE 0 END), 0) AS account_daily,
           COUNT(DISTINCT CASE WHEN goal_id = $2 AND COALESCE(campaign_status, 'active') = 'active' THEN campaign_id ELSE NULL END)::int AS goal_live_count,
           COUNT(*) FILTER (WHERE currency <> $3 AND COALESCE(campaign_status, 'active') NOT IN ('paused', 'failed'))::int AS other_currency
         FROM active_reserves`,
        [input.workspaceId, input.goalId, input.currency]
      );

      const row = totals.rows[0];
      if (Number(row?.other_currency ?? 0) > 0) {
        return {
          ok: false,
          code: 'currency_mismatch',
          message: `Workspace has live reservations in another currency than ${input.currency}; Ads never adds amounts across currencies.`,
        };
      }
      const check = evaluateLedgerReservation(
        {
          goalReservedLifetimeUsd: Number(row?.goal_lifetime ?? 0),
          goalReservedDailyUsd: Number(row?.goal_daily ?? 0),
          accountReservedDailyUsd: Number(row?.account_daily ?? 0),
          goalLiveCampaignCount: Number(row?.goal_live_count ?? 0),
        },
        input.caps,
        {
          lifetimeAllocationUsd: input.lifetimeAllocationUsd,
          dailyAllocationUsd: input.dailyAllocationUsd,
          isNewLiveCampaign: input.isNewLiveCampaign,
        }
      );

      if (!check.ok) return check;

      const entryId = randomUUID();
      await client.query(
        `INSERT INTO ads.budget_ledger
          (id, workspace_id, goal_id, campaign_id, platform, kind, amount_usd, daily_allocation_usd, currency, idempotency_key, created_at)
         VALUES ($1::uuid, $2, $3, $4, $5, 'reserve', $6, $7, $8, $9, $10::timestamptz)`,
        [
          entryId,
          input.workspaceId,
          input.goalId,
          input.campaignId,
          input.platform,
          input.lifetimeAllocationUsd,
          input.dailyAllocationUsd,
          input.currency,
          input.idempotencyKey,
          input.nowIso,
        ]
      );
      return { ok: true, entryId };
    },
    async releaseGoalBudget(input) {
      const releaseKey = `${input.idempotencyKey}:release`;
      await client.query(
        `INSERT INTO ads.budget_ledger
          (id, workspace_id, goal_id, campaign_id, platform, kind, amount_usd, daily_allocation_usd, currency, idempotency_key, created_at)
         SELECT $1::uuid, workspace_id, goal_id, campaign_id, platform, 'release', amount_usd, daily_allocation_usd, currency, $2, $3::timestamptz
         FROM ads.budget_ledger
         WHERE workspace_id = $4 AND idempotency_key = $5 AND kind = 'reserve'
         ON CONFLICT (workspace_id, idempotency_key, kind) DO NOTHING`,
        [randomUUID(), releaseKey, input.nowIso, input.workspaceId, input.idempotencyKey]
      );
    },
    async campaignReservedDaily(workspaceId, campaignId) {
      const res = await client.query<{ daily: string | number | null }>(
        `SELECT COALESCE(SUM(r.daily_allocation_usd), 0) AS daily
         FROM ads.budget_ledger r
         WHERE r.workspace_id = $1 AND r.campaign_id = $2 AND r.kind = 'reserve'
           AND NOT EXISTS (
             SELECT 1 FROM ads.budget_ledger rel
             WHERE rel.workspace_id = r.workspace_id AND rel.kind = 'release'
               AND rel.idempotency_key = r.idempotency_key || ':release'
           )`,
        [workspaceId, campaignId]
      );
      return Number(res.rows[0]?.daily ?? 0);
    },
    async freeGoalDaily(input) {
      if (!(input.dailyFreeUsd > 0)) return;
      await client.query(
        `INSERT INTO ads.budget_ledger
          (id, workspace_id, goal_id, campaign_id, platform, kind, amount_usd, daily_allocation_usd, currency, idempotency_key, created_at)
         VALUES ($1::uuid, $2, $3, $4, $5, 'reserve', 0, $6, $7, $8, $9::timestamptz)
         ON CONFLICT (workspace_id, idempotency_key, kind) DO NOTHING`,
        [
          randomUUID(),
          input.workspaceId,
          input.goalId,
          input.campaignId,
          input.platform,
          -input.dailyFreeUsd,
          input.currency,
          `${input.idempotencyKey}:free`,
          input.nowIso,
        ]
      );
    },
    async getCampaignTodaySpend(workspaceId, probaCampaignId, spendDate) {
      const res = await client.query<{ spend: number }>(
        `SELECT COALESCE(spend, 0) AS spend
         FROM ads.campaign_daily_spend
         WHERE workspace_id = $1 AND proba_campaign_id = $2::uuid AND spend_date = $3::date`,
        [workspaceId, probaCampaignId, spendDate]
      );
      return Number(res.rows[0]?.spend ?? 0);
    },
    async getGoalActualSpend(workspaceId, goalId, currency) {
      if (currency) {
        const res = await client.query<{ spend: number }>(
          `SELECT COALESCE(SUM(spend), 0) AS spend
           FROM ads.campaign_daily_spend
           WHERE workspace_id = $1 AND goal_id = $2::uuid AND currency = $3`,
          [workspaceId, goalId, currency]
        );
        return Number(res.rows[0]?.spend ?? 0);
      }
      const res = await client.query<{ currency: string; spend: number }>(
        `SELECT currency, COALESCE(SUM(spend), 0) AS spend
         FROM ads.campaign_daily_spend
         WHERE workspace_id = $1 AND goal_id = $2::uuid
         GROUP BY currency`,
        [workspaceId, goalId]
      );
      if (res.rows.length > 1) {
        throw new DomainRefusedError(
          'currency_mismatch',
          `Goal ${goalId} has daily spend in multiple currencies (${res.rows.map((r) => r.currency).join(', ')}); Ads never adds amounts across currencies.`
        );
      }
      return Number(res.rows[0]?.spend ?? 0);
    },
    async getWorkspaceMonthSpend(workspaceId, monthStartDate, currency) {
      if (currency) {
        const res = await client.query<{ spend: number }>(
          `SELECT COALESCE(SUM(spend), 0) AS spend
           FROM ads.campaign_daily_spend
           WHERE workspace_id = $1 AND spend_date >= $2::date AND currency = $3`,
          [workspaceId, monthStartDate, currency]
        );
        return Number(res.rows[0]?.spend ?? 0);
      }
      const res = await client.query<{ currency: string; spend: number }>(
        `SELECT currency, COALESCE(SUM(spend), 0) AS spend
         FROM ads.campaign_daily_spend
         WHERE workspace_id = $1 AND spend_date >= $2::date
         GROUP BY currency`,
        [workspaceId, monthStartDate]
      );
      if (res.rows.length > 1) {
        throw new DomainRefusedError(
          'currency_mismatch',
          `Workspace ${workspaceId} has monthly spend in multiple currencies (${res.rows.map((r) => r.currency).join(', ')}); Ads never adds amounts across currencies.`
        );
      }
      return Number(res.rows[0]?.spend ?? 0);
    },
  };
}

export class PostgresStore implements AdsStore {
  constructor(private readonly pool: pg.Pool) {}

  async withTransaction<T>(fn: (tx: AdsTx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(txImpl(client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listMetricsSyncTargets(platform: AdPlatform, limit: number): Promise<CampaignRecord[]> {
    const result = await this.pool.query(
      // Active campaigns first so paused/old failures never starve active spend monitoring;
      // campaigns with repeated sync failures back off via sync_next_retry_at.
      `SELECT *, (created_at > now() - interval '72 hours') AS in_learning FROM ads.campaigns
        WHERE platform = $1 AND status = ANY($2::text[])
          AND provider_campaign_id IS NOT NULL AND provider_account_id IS NOT NULL
          AND (status = 'active' OR sync_next_retry_at IS NULL OR sync_next_retry_at <= now())
        ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, last_synced_at ASC NULLS FIRST, workspace_id, proba_campaign_id
        LIMIT $3`,
      [platform, [...METRICS_SYNC_STATUSES], limit]
    );
    return result.rows.map(asCampaign);
  }

  async upsertCampaignDailySpend(rows: CampaignDailySpendRecord[]): Promise<void> {
    for (const r of rows) {
      await this.pool.query(
        `INSERT INTO ads.campaign_daily_spend
          (workspace_id, goal_id, proba_campaign_id, platform, spend_date, spend, impressions, clicks, conversions, currency, updated_at)
         VALUES ($1, $2::uuid, $3::uuid, $4, $5::date, $6, $7, $8, $9, $10, now())
         ON CONFLICT (workspace_id, proba_campaign_id, spend_date) DO UPDATE SET
           goal_id = COALESCE(EXCLUDED.goal_id, ads.campaign_daily_spend.goal_id),
           spend = EXCLUDED.spend,
           impressions = EXCLUDED.impressions,
           clicks = EXCLUDED.clicks,
           conversions = EXCLUDED.conversions,
           currency = EXCLUDED.currency,
           updated_at = now()`,
        [
          r.workspaceId,
          r.goalId ?? null,
          r.probaCampaignId,
          r.platform,
          r.spendDate,
          r.spend,
          Math.round(r.impressions),
          Math.round(r.clicks),
          r.conversions,
          r.currency,
        ]
      );
    }
  }

  async listGoalActualSpends(workspaceId: string, goalIds: string[], currency?: string): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const id of goalIds) out[id] = 0;
    if (goalIds.length === 0) return out;
    if (currency) {
      const res = await this.pool.query<{ goal_id: string; spend: number }>(
        `SELECT goal_id::text AS goal_id, COALESCE(SUM(spend), 0) AS spend
         FROM ads.campaign_daily_spend
         WHERE workspace_id = $1 AND goal_id = ANY($2::uuid[]) AND currency = $3
         GROUP BY goal_id`,
        [workspaceId, goalIds, currency]
      );
      for (const row of res.rows) out[row.goal_id] = Number(row.spend ?? 0);
      return out;
    }
    const res = await this.pool.query<{ goal_id: string; currency: string; spend: number }>(
      `SELECT goal_id::text AS goal_id, currency, COALESCE(SUM(spend), 0) AS spend
       FROM ads.campaign_daily_spend
       WHERE workspace_id = $1 AND goal_id = ANY($2::uuid[])
       GROUP BY goal_id, currency`,
      [workspaceId, goalIds]
    );
    const seenCurrency = new Map<string, string>();
    for (const row of res.rows) {
      const prev = seenCurrency.get(row.goal_id);
      if (prev && prev !== row.currency) {
        throw new DomainRefusedError(
          'currency_mismatch',
          `Goal ${row.goal_id} has daily spend in multiple currencies (${prev}, ${row.currency}); Ads never adds amounts across currencies.`
        );
      }
      seenCurrency.set(row.goal_id, row.currency);
      out[row.goal_id] = Number(row.spend ?? 0);
    }
    return out;
  }

  async markCampaignSyncResult(workspaceId: string, probaCampaignId: string, ok: boolean, nowIso: string): Promise<void> {
    if (ok) {
      await this.pool.query(
        `UPDATE ads.campaigns
         SET last_synced_at = $3::timestamptz, sync_error_count = 0, sync_next_retry_at = NULL
         WHERE workspace_id = $1 AND proba_campaign_id = $2::uuid`,
        [workspaceId, probaCampaignId, nowIso]
      );
      return;
    }
    await this.pool.query(
      `UPDATE ads.campaigns
       SET last_synced_at = $3::timestamptz,
           sync_error_count = sync_error_count + 1,
           sync_next_retry_at = $3::timestamptz + (
             LEAST(1440, 15 * POWER(4, LEAST(sync_error_count, 3))) * interval '1 minute'
           )
       WHERE workspace_id = $1 AND proba_campaign_id = $2::uuid`,
      [workspaceId, probaCampaignId, nowIso]
    );
  }

  async listActiveWorkspaceCampaigns(workspaceId: string): Promise<CampaignRecord[]> {
    const result = await this.pool.query(
      `SELECT * FROM ads.campaigns
        WHERE workspace_id = $1 AND status = 'active'
        ORDER BY proba_campaign_id`,
      [workspaceId]
    );
    return result.rows.map(asCampaign);
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async claimOutbox(limit: number, leaseMs: number): Promise<Array<{ id: string; event: AuditEvent }>> {
    const result = await this.pool.query(
      `UPDATE ads.audit_outbox SET locked_until = now() + ($2::int * interval '1 millisecond'), attempts = attempts + 1
       WHERE id IN (
         SELECT id FROM ads.audit_outbox
         WHERE published_at IS NULL AND (locked_until IS NULL OR locked_until < now())
         ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       RETURNING id, payload`,
      [limit, leaseMs]
    );
    return result.rows
      .map((r) => ({ id: String(r.id), event: r.payload as AuditEvent }))
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  }

  async markOutboxPublished(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.pool.query(`UPDATE ads.audit_outbox SET published_at = now(), last_error = NULL WHERE id = ANY($1::bigint[])`, [ids]);
  }

  async markOutboxFailed(ids: string[], error: string): Promise<void> {
    if (ids.length === 0) return;
    await this.pool.query(`UPDATE ads.audit_outbox SET last_error = $2 WHERE id = ANY($1::bigint[])`, [ids, error.slice(0, 1000)]);
  }
}
