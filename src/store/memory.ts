import { randomUUID } from 'node:crypto';
import { DomainRefusedError } from '../errors.js';
import type { AuditEvent } from '../protocol.js';
import type { AdPlatform } from '../types/http.js';
import {
  evaluateLedgerReservation,
  type GoalLedgerCaps,
  type LedgerEntryRecord,
} from '../domain/ledger.js';
import { METRICS_SYNC_STATUSES } from './port.js';
import type {
  AdsStore,
  AdsTx,
  CampaignDailySpendRecord,
  CampaignRecord,
  ClaimExisting,
  ClaimNew,
  CommandRecord,
  CommandStatus,
  MetricsSnapshotRecord,
  ProviderAccountRecord,
} from './port.js';

class Mutex {
  private chain: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}

/**
 * In-process store for unit tests labeled [fake-store]. Not durable. Not used
 * in production.
 */
export class MemoryStore implements AdsStore {
  readonly commands = new Map<string, CommandRecord>();
  readonly campaigns = new Map<string, CampaignRecord>();
  readonly accounts = new Map<string, ProviderAccountRecord>();
  readonly outbox: AuditEvent[] = [];
  readonly metricsSnapshots: MetricsSnapshotRecord[] = [];
  readonly dailySpend = new Map<string, CampaignDailySpendRecord>();
  readonly syncBackoff = new Map<string, { errorCount: number; nextRetryAt: string }>();
  readonly goalCaps = new Map<
    string,
    Pick<GoalLedgerCaps, 'goalLifetimeCapUsd' | 'goalDailyCapUsd' | 'maxLivePerGoal'>
  >();
  readonly ledger: LedgerEntryRecord[] = [];
  private readonly mutex = new Mutex();

  private key(workspaceId: string, id: string): string {
    return `${workspaceId}\n${id}`;
  }

  withTransaction<T>(fn: (tx: AdsTx) => Promise<T>): Promise<T> {
    return this.mutex.run(() => fn(this.tx()));
  }

  private tx(): AdsTx {
    return {
      claimCommand: async (input) => {
        const k = this.key(input.workspaceId, input.idempotencyKey);
        const existing = this.commands.get(k);
        if (existing) return { kind: 'existing', record: { ...existing } } satisfies ClaimExisting;
        const record: CommandRecord = {
          workspaceId: input.workspaceId,
          idempotencyKey: input.idempotencyKey,
          fingerprint: input.fingerprint,
          verb: input.verb,
          request: input.request,
          status: 'pending',
          result: null,
          campaignId: null,
        };
        this.commands.set(k, record);
        return { kind: 'claimed', record: { ...record } } satisfies ClaimNew;
      },
      completeCommand: async (input) => {
        const row = this.commands.get(this.key(input.workspaceId, input.idempotencyKey));
        if (!row) return;
        row.status = input.status;
        row.result = input.result;
        row.campaignId = input.campaignId ?? row.campaignId;
      },
      markInFlight: async (workspaceId, idempotencyKey, campaignId) => {
        const row = this.commands.get(this.key(workspaceId, idempotencyKey));
        if (!row) return;
        row.status = 'in_flight';
        row.campaignId = campaignId;
      },
      getCampaign: async (workspaceId, probaCampaignId) => {
        const row = this.campaigns.get(this.key(workspaceId, probaCampaignId));
        return row ? { ...row } : undefined;
      },
      insertCampaign: async (row) => {
        this.campaigns.set(this.key(row.workspaceId, row.probaCampaignId), { ...row });
      },
      updateCampaignCas: async (workspaceId, probaCampaignId, expectedVersion, patch) => {
        const row = this.campaigns.get(this.key(workspaceId, probaCampaignId));
        if (!row || row.version !== expectedVersion) return undefined;
        Object.assign(row, patch, { version: expectedVersion + 1 });
        return { ...row };
      },
      lockCampaign: async (workspaceId, probaCampaignId) => {
        const row = this.campaigns.get(this.key(workspaceId, probaCampaignId));
        return row ? { ...row } : undefined;
      },
      listAccounts: async (workspaceId, platform) =>
        [...this.accounts.values()].filter((a) => a.workspaceId === workspaceId && a.platform === platform),
      upsertAccount: async (row) => {
        this.accounts.set(`${row.workspaceId}\n${row.platform}\n${row.accountId}`, { ...row });
      },
      enqueueAudit: async (event) => {
        this.outbox.push(event);
      },
      setGoalBudgetCaps: async (workspaceId, goalId, caps) => {
        this.goalCaps.set(this.key(workspaceId, goalId), { ...caps });
      },
      getGoalBudgetCaps: async (workspaceId, goalId) => {
        const found = this.goalCaps.get(this.key(workspaceId, goalId));
        return found ? { ...found } : undefined;
      },
      reserveGoalBudget: async (input) => {
        const existing = this.ledger.find(
          (e) =>
            e.workspaceId === input.workspaceId &&
            e.idempotencyKey === input.idempotencyKey &&
            e.kind === 'reserve'
        );
        if (existing) {
          return { ok: true, entryId: existing.id };
        }

        const releasedCampaigns = new Set(
          this.ledger
            .filter((e) => e.workspaceId === input.workspaceId && e.kind === 'release' && e.campaignId)
            .map((e) => `${e.campaignId}\n${e.idempotencyKey.replace(/:release$/, '')}`)
        );

        const activeReservations = this.ledger.filter(
          (e) =>
            e.workspaceId === input.workspaceId &&
            e.kind === 'reserve' &&
            !releasedCampaigns.has(`${e.campaignId ?? ''}\n${e.idempotencyKey}`)
        );

        if (activeReservations.some((e) => e.currency && e.currency !== input.currency)) {
          return {
            ok: false,
            code: 'currency_mismatch',
            message: `Workspace has live reservations in another currency than ${input.currency}; Ads never adds amounts across currencies.`,
          };
        }
        const isDailyActive = (e: LedgerEntryRecord) => {
          if (!e.campaignId) return true;
          const camp = this.campaigns.get(this.key(e.workspaceId, e.campaignId));
          return !camp || (camp.status !== 'paused' && camp.status !== 'failed');
        };
        const goalReservedLifetimeUsd = activeReservations
          .filter((e) => e.goalId === input.goalId)
          .reduce((sum, e) => sum + e.amountUsd, 0);
        const goalReservedDailyUsd = activeReservations
          .filter((e) => e.goalId === input.goalId && isDailyActive(e))
          .reduce((sum, e) => sum + e.dailyAllocationUsd, 0);
        const accountReservedDailyUsd = activeReservations
          .filter(isDailyActive)
          .reduce((sum, e) => sum + e.dailyAllocationUsd, 0);
        const goalLiveCampaignCount = new Set(
          activeReservations
            .filter((e) => e.goalId === input.goalId && e.campaignId)
            .map((e) => e.campaignId as string)
        ).size;

        const check = evaluateLedgerReservation(
          {
            goalReservedLifetimeUsd,
            goalReservedDailyUsd,
            accountReservedDailyUsd,
            goalLiveCampaignCount,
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
        this.ledger.push({
          id: entryId,
          workspaceId: input.workspaceId,
          goalId: input.goalId,
          campaignId: input.campaignId,
          platform: input.platform,
          kind: 'reserve',
          amountUsd: input.lifetimeAllocationUsd,
          dailyAllocationUsd: input.dailyAllocationUsd,
          currency: input.currency,
          idempotencyKey: input.idempotencyKey,
          createdAt: input.nowIso,
        });
        return { ok: true, entryId };
      },
      releaseGoalBudget: async (input) => {
        const releaseKey = `${input.idempotencyKey}:release`;
        const already = this.ledger.some(
          (e) =>
            e.workspaceId === input.workspaceId &&
            e.idempotencyKey === releaseKey &&
            e.kind === 'release'
        );
        if (already) return;
        const original = this.ledger.find(
          (e) =>
            e.workspaceId === input.workspaceId &&
            e.idempotencyKey === input.idempotencyKey &&
            e.kind === 'reserve'
        );
        if (!original) return;
        this.ledger.push({
          id: randomUUID(),
          workspaceId: input.workspaceId,
          goalId: input.goalId,
          campaignId: input.campaignId,
          platform: original.platform,
          kind: 'release',
          amountUsd: original.amountUsd,
          dailyAllocationUsd: original.dailyAllocationUsd,
          currency: original.currency,
          idempotencyKey: releaseKey,
          createdAt: input.nowIso,
        });
      },
      campaignReservedDaily: async (workspaceId, campaignId) => {
        const released = new Set(
          this.ledger
            .filter((e) => e.workspaceId === workspaceId && e.kind === 'release')
            .map((e) => e.idempotencyKey.replace(/:release$/, ''))
        );
        return this.ledger
          .filter((e) => e.workspaceId === workspaceId && e.campaignId === campaignId && e.kind === 'reserve' && !released.has(e.idempotencyKey))
          .reduce((sum, e) => sum + e.dailyAllocationUsd, 0);
      },
      freeGoalDaily: async (input) => {
        if (!(input.dailyFreeUsd > 0)) return;
        const key = `${input.idempotencyKey}:free`;
        if (this.ledger.some((e) => e.workspaceId === input.workspaceId && e.idempotencyKey === key && e.kind === 'reserve')) return;
        this.ledger.push({
          id: randomUUID(),
          workspaceId: input.workspaceId,
          goalId: input.goalId,
          campaignId: input.campaignId,
          platform: input.platform,
          kind: 'reserve',
          amountUsd: 0,
          dailyAllocationUsd: -input.dailyFreeUsd,
          currency: input.currency,
          idempotencyKey: key,
          createdAt: input.nowIso,
        });
      },
      getCampaignTodaySpend: async (workspaceId, probaCampaignId, spendDate) => {
        const row = this.dailySpend.get(`${workspaceId}:${probaCampaignId}:${spendDate}`);
        return row ? row.spend : 0;
      },
      getGoalActualSpend: async (workspaceId, goalId, currency) => {
        let total = 0;
        let seenCurrency: string | undefined;
        for (const row of this.dailySpend.values()) {
          if (row.workspaceId !== workspaceId || row.goalId !== goalId) continue;
          if (currency) {
            if (row.currency === currency) total += row.spend;
          } else {
            if (seenCurrency && seenCurrency !== row.currency) {
              throw new DomainRefusedError(
                'currency_mismatch',
                `Goal ${goalId} has daily spend in multiple currencies (${seenCurrency}, ${row.currency}); Ads never adds amounts across currencies.`
              );
            }
            seenCurrency = row.currency;
            total += row.spend;
          }
        }
        return total;
      },
      getWorkspaceMonthSpend: async (workspaceId, monthStartDate, currency) => {
        let total = 0;
        let seenCurrency: string | undefined;
        for (const row of this.dailySpend.values()) {
          if (row.workspaceId !== workspaceId || row.spendDate < monthStartDate) continue;
          if (currency) {
            if (row.currency === currency) total += row.spend;
          } else {
            if (seenCurrency && seenCurrency !== row.currency) {
              throw new DomainRefusedError(
                'currency_mismatch',
                `Workspace ${workspaceId} has monthly spend in multiple currencies (${seenCurrency}, ${row.currency}); Ads never adds amounts across currencies.`
              );
            }
            seenCurrency = row.currency;
            total += row.spend;
          }
        }
        return total;
      },
    };
  }

  async listMetricsSyncTargets(platform: AdPlatform, limit: number): Promise<CampaignRecord[]> {
    const nowIso = new Date().toISOString();
    return [...this.campaigns.values()]
      .filter((c) => {
        if (
          c.platform !== platform ||
          !METRICS_SYNC_STATUSES.includes(c.status) ||
          !c.providerCampaignId ||
          !c.providerAccountId
        ) {
          return false;
        }
        const backoff = this.syncBackoff.get(this.key(c.workspaceId, c.probaCampaignId));
        return !backoff || backoff.nextRetryAt <= nowIso;
      })
      .sort((a, b) => {
        const pa = a.status === 'active' ? 0 : 1;
        const pb = b.status === 'active' ? 0 : 1;
        if (pa !== pb) return pa - pb;
        return (a.workspaceId + a.probaCampaignId).localeCompare(b.workspaceId + b.probaCampaignId);
      })
      .slice(0, limit)
      .map((c) => ({ ...c }));
  }

  async recordMetricsSnapshot(snapshot: MetricsSnapshotRecord): Promise<void> {
    this.metricsSnapshots.push({ ...snapshot });
  }

  async upsertCampaignDailySpend(rows: CampaignDailySpendRecord[]): Promise<void> {
    for (const r of rows) {
      this.dailySpend.set(`${r.workspaceId}:${r.probaCampaignId}:${r.spendDate}`, { ...r });
    }
  }

  async listGoalActualSpends(workspaceId: string, goalIds: string[], currency?: string): Promise<Record<string, number>> {
    const wanted = new Set(goalIds);
    const out: Record<string, number> = {};
    for (const id of goalIds) out[id] = 0;
    const seenCurrency = new Map<string, string>();
    for (const row of this.dailySpend.values()) {
      if (row.workspaceId !== workspaceId || !row.goalId || !wanted.has(row.goalId)) continue;
      if (currency) {
        if (row.currency === currency) out[row.goalId] = (out[row.goalId] ?? 0) + row.spend;
      } else {
        const prev = seenCurrency.get(row.goalId);
        if (prev && prev !== row.currency) {
          throw new DomainRefusedError(
            'currency_mismatch',
            `Goal ${row.goalId} has daily spend in multiple currencies (${prev}, ${row.currency}); Ads never adds amounts across currencies.`
          );
        }
        seenCurrency.set(row.goalId, row.currency);
        out[row.goalId] = (out[row.goalId] ?? 0) + row.spend;
      }
    }
    return out;
  }

  async markCampaignSyncResult(workspaceId: string, probaCampaignId: string, ok: boolean, nowIso: string): Promise<void> {
    const k = this.key(workspaceId, probaCampaignId);
    if (ok) {
      this.syncBackoff.delete(k);
      return;
    }
    const prev = this.syncBackoff.get(k);
    const errorCount = (prev?.errorCount ?? 0) + 1;
    const backoffMinutes = Math.min(24 * 60, 15 * Math.pow(4, Math.min(errorCount - 1, 3)));
    const nextRetryAt = new Date(Date.parse(nowIso) + backoffMinutes * 60 * 1000).toISOString();
    this.syncBackoff.set(k, { errorCount, nextRetryAt });
  }

  async listActiveWorkspaceCampaigns(workspaceId: string): Promise<CampaignRecord[]> {
    return [...this.campaigns.values()]
      .filter((c) => c.workspaceId === workspaceId && c.status === 'active')
      .sort((a, b) => a.probaCampaignId.localeCompare(b.probaCampaignId))
      .map((c) => ({ ...c }));
  }

  async ping(): Promise<void> {
    return;
  }

  async close(): Promise<void> {
    return;
  }

  async claimOutbox(limit: number, _leaseMs: number): Promise<Array<{ id: string; event: AuditEvent }>> {
    return this.outbox.slice(0, limit).map((event, i) => ({ id: String(i + 1), event }));
  }

  publishedOutboxIds: string[] = [];

  async markOutboxPublished(ids: string[]): Promise<void> {
    this.publishedOutboxIds.push(...ids);
  }

  async markOutboxFailed(_ids: string[], _error: string): Promise<void> {
    return;
  }

  forceCommandStatus(workspaceId: string, key: string, status: CommandStatus): void {
    const row = this.commands.get(this.key(workspaceId, key));
    if (row) row.status = status;
  }
}
