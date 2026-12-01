import type { AuditEvent } from '../protocol.js';
import type { AdPlatform, AdsDomainResult } from '../types/http.js';
import type {
  GoalLedgerCaps,
  LedgerCheckResult,
  LedgerReservationInput,
} from '../domain/ledger.js';

export type CommandStatus = 'pending' | 'in_flight' | 'succeeded' | 'failed' | 'ambiguous';
export type CampaignStatus = 'draft' | 'active' | 'paused' | 'failed' | 'ambiguous';

export interface CommandRecord {
  workspaceId: string;
  idempotencyKey: string;
  fingerprint: string;
  verb: string;
  request: unknown;
  status: CommandStatus;
  result: AdsDomainResult | null;
  campaignId: string | null;
}

export interface CampaignRecord {
  workspaceId: string;
  probaCampaignId: string;
  userId: string;
  goalId?: string;
  name: string;
  landingPageUrl: string;
  dailyBudget: number;
  currency: string;
  platform: AdPlatform;
  status: CampaignStatus;
  version: number;
  lockCommandKey?: string | null;
  provider?: AdPlatform;
  providerAccountId?: string;
  providerCampaignId?: string;
  providerAdGroupId?: string;
  providerAdId?: string;
  reconcile?: Record<string, unknown> | null;
  inLearning?: boolean;
}

export interface ProviderAccountRecord {
  workspaceId: string;
  platform: AdPlatform;
  accountId: string;
  status: 'unconfigured' | 'ready' | 'unauthorized';
}

export interface ClaimNew {
  kind: 'claimed';
  record: CommandRecord;
}

export interface ClaimExisting {
  kind: 'existing';
  record: CommandRecord;
}

export interface AdsTx {
  claimCommand(input: {
    workspaceId: string;
    idempotencyKey: string;
    fingerprint: string;
    verb: string;
    request: unknown;
  }): Promise<ClaimNew | ClaimExisting>;
  completeCommand(input: {
    workspaceId: string;
    idempotencyKey: string;
    status: CommandStatus;
    result: AdsDomainResult;
    campaignId?: string | null;
  }): Promise<void>;
  markInFlight(workspaceId: string, idempotencyKey: string, campaignId: string): Promise<void>;
  getCampaign(workspaceId: string, probaCampaignId: string): Promise<CampaignRecord | undefined>;
  insertCampaign(row: CampaignRecord): Promise<void>;
  updateCampaignCas(
    workspaceId: string,
    probaCampaignId: string,
    expectedVersion: number,
    patch: Partial<CampaignRecord>
  ): Promise<CampaignRecord | undefined>;
  lockCampaign(workspaceId: string, probaCampaignId: string): Promise<CampaignRecord | undefined>;
  listAccounts(workspaceId: string, platform: AdPlatform): Promise<ProviderAccountRecord[]>;
  upsertAccount(row: ProviderAccountRecord): Promise<void>;
  enqueueAudit(event: AuditEvent): Promise<void>;
  setGoalBudgetCaps(
    workspaceId: string,
    goalId: string,
    caps: Pick<GoalLedgerCaps, 'goalLifetimeCapUsd' | 'goalDailyCapUsd' | 'maxLivePerGoal'>
  ): Promise<void>;
  getGoalBudgetCaps(
    workspaceId: string,
    goalId: string
  ): Promise<Pick<GoalLedgerCaps, 'goalLifetimeCapUsd' | 'goalDailyCapUsd' | 'maxLivePerGoal'> | undefined>;
  reserveGoalBudget(
    input: LedgerReservationInput & { caps: GoalLedgerCaps; isNewLiveCampaign: boolean }
  ): Promise<LedgerCheckResult>;
  releaseGoalBudget(input: {
    workspaceId: string;
    goalId: string;
    campaignId: string;
    idempotencyKey: string;
    nowIso: string;
  }): Promise<void>;
  /** Net daily allocation the ledger still holds for one campaign (reserves minus releases and frees). */
  campaignReservedDaily(workspaceId: string, campaignId: string): Promise<number>;
  /**
   * Frees daily allocation after a provider-confirmed budget cut or pause (dailyFreeUsd > 0). Stored as a negative
   * daily reserve keyed `${idempotencyKey}:free`, so it is idempotent; the lifetime reservation is never freed.
   */
  freeGoalDaily(input: {
    workspaceId: string;
    goalId: string;
    campaignId: string;
    platform: LedgerReservationInput['platform'];
    idempotencyKey: string;
    dailyFreeUsd: number;
    currency: string;
    nowIso: string;
  }): Promise<void>;
  getCampaignTodaySpend?(workspaceId: string, probaCampaignId: string, spendDate: string): Promise<number>;
  getGoalActualSpend?(workspaceId: string, goalId: string, currency?: string): Promise<number>;
  getWorkspaceMonthSpend?(workspaceId: string, monthStartDate: string, currency?: string): Promise<number>;
}

/** Campaign statuses the metrics sync reads reports for (read-only; never drafts, failed or ambiguous rows). */
export const METRICS_SYNC_STATUSES: readonly CampaignStatus[] = ['active', 'paused'];

export interface CampaignDailySpendRecord {
  workspaceId: string;
  goalId?: string;
  probaCampaignId: string;
  platform: AdPlatform;
  spendDate: string;
  spend: number;
  impressions: number;
  clicks: number;
  conversions: number;
  currency: string;
}

export interface MetricsSnapshotRecord {
  workspaceId: string;
  probaCampaignId: string;
  platform: AdPlatform;
  periodStart: string;
  periodEnd: string;
  impressions: number | null;
  clicks: number | null;
  spend: number | null;
  conversions: number | null;
  recordedAt: string;
}

export interface AdsStore {
  withTransaction<T>(fn: (tx: AdsTx) => Promise<T>): Promise<T>;
  /**
   * Campaigns with a provider campaign + account mapping on this platform, in a sync status,
   * across workspaces (the scheduler then scopes each fetch to the row's own workspace and user).
   */
  listMetricsSyncTargets(platform: AdPlatform, limit: number): Promise<CampaignRecord[]>;
  recordMetricsSnapshot?(snapshot: MetricsSnapshotRecord): Promise<void>;
  upsertCampaignDailySpend?(rows: CampaignDailySpendRecord[]): Promise<void>;
  listGoalActualSpends?(workspaceId: string, goalIds: string[], currency?: string): Promise<Record<string, number>>;
  markCampaignSyncResult?(workspaceId: string, probaCampaignId: string, ok: boolean, nowIso: string): Promise<void>;
  listActiveWorkspaceCampaigns?(workspaceId: string): Promise<CampaignRecord[]>;
  ping(): Promise<void>;
  close(): Promise<void>;
  claimOutbox?(limit: number, leaseMs: number): Promise<Array<{ id: string; event: AuditEvent }>>;
  markOutboxPublished?(ids: string[]): Promise<void>;
  markOutboxFailed?(ids: string[], error: string): Promise<void>;
}
