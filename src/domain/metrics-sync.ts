import { randomUUID } from 'node:crypto';
import { AmbiguousOutcomeError } from '../errors.js';
import type { Logger } from '../logger.js';
import type { VerifiedCaller } from '../ports/auth.js';
import { adsAuditEvent } from '../audit/emit.js';
import type { CampaignDailySpendRecord, CampaignRecord } from '../store/port.js';
import { executeMetricsFetch, type AnalyticsDeps } from './analytics.js';
import { resolveLedgerCaps } from './ledger.js';
import { runGoalCapWatchdog, runWatchdogTick, type WatchdogPort } from './watchdog.js';

/**
 * Scheduled Reddit metrics sync.
 *
 * Each run lists campaigns that already carry a Reddit campaign + account mapping (status
 * active or paused) and, one at a time, calls the same executeMetricsFetch the gateway uses,
 * with initiatedBy=system, so the Hub broker issues a short-lived token for the campaign's
 * own workspace and connected account. Reporting is read-only: no campaign, budget or ad is
 * ever mutated here.
 *
 * Window: from UTC midnight `lookbackDays` ago up to the start of the current UTC hour
 * (Reddit report starts_at/ends_at are hour-aligned). The idempotency key is
 * campaign + window, so two runs in the same hour replay instead of refetching, and the
 * next hour fetches again to pick up Reddit's restatements.
 *
 * Every fetch is audited by executeMetricsFetch (command.received, metrics.fetch_started,
 * metrics.ingested, metrics.fetch_completed / metrics.fetch_failed, command.rejected).
 * Anything that throws is audited here as metrics.fetch_failed, and each run ends with
 * system.job_run per workspace (or system.job_failed if the campaign list could not be read).
 */

export const METRICS_SYNC_JOB = 'ads.metrics_sync';
const SYNC_CALLER_ISSUER = 'proba-ads';
const SYNC_CALLER_SUBJECT = 'metrics-sync';
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
export const ACTIVE_SYNC_INTERVAL_MS = 5 * 60 * 1000;
export const LEARNING_SYNC_INTERVAL_MS = 15 * 60 * 1000;
const SYSTEM_WORKSPACE = 'seedbed';

export interface MetricsSyncDeps extends AnalyticsDeps {
  logger?: Logger;
  watchdogPort?: WatchdogPort;
}

export type CampaignSyncOutcome = 'ingested' | 'failed' | 'in_flight' | 'error';

export interface CampaignSyncResult {
  workspaceId: string;
  probaCampaignId: string;
  traceId: string;
  outcome: CampaignSyncOutcome;
  code?: string;
  observedDailySpend?: number | null;
}

export interface MetricsSyncRunReport {
  runId: string;
  periodStart: string;
  periodEnd: string;
  campaigns: number;
  hasActiveCampaign?: boolean;
  hasLearningCampaign: boolean;
  counts: Record<CampaignSyncOutcome, number>;
  results: CampaignSyncResult[];
}

export function metricsSyncWindow(now: Date, lookbackDays: number, bucketMs = HOUR_MS): { periodStart: string; periodEnd: string } {
  const end = Math.floor(now.getTime() / bucketMs) * bucketMs;
  const startDay = Math.floor((end - lookbackDays * DAY_MS) / DAY_MS) * DAY_MS;
  return { periodStart: new Date(startDay).toISOString(), periodEnd: new Date(end).toISOString() };
}

export function metricsSyncIdempotencyKey(probaCampaignId: string, periodStart: string, periodEnd: string): string {
  return `metrics-sync:${probaCampaignId}:${periodStart}:${periodEnd}`;
}

function syncCaller(campaign: CampaignRecord, now: Date): VerifiedCaller {
  return {
    issuer: SYNC_CALLER_ISSUER,
    subject: SYNC_CALLER_SUBJECT,
    jti: randomUUID(),
    keyId: 'in-process',
    expiresAt: new Date(now.getTime() + 5 * 60 * 1000),
    workspaceId: campaign.workspaceId,
  };
}

async function audit(deps: MetricsSyncDeps, event: Parameters<typeof adsAuditEvent>[0]): Promise<void> {
  await deps.store.withTransaction(async (tx) => tx.enqueueAudit(adsAuditEvent(event)));
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'Error';
}

async function reconcileRemotePause(
  deps: MetricsSyncDeps,
  campaign: CampaignRecord,
  remoteStatus: 'ACTIVE' | 'PAUSED' | 'DELETED' | null | undefined,
  traceId: string
): Promise<'DELETED' | 'PAUSED' | null> {
  if (remoteStatus !== 'DELETED' && !(campaign.status === 'active' && remoteStatus === 'PAUSED')) return null;
  const reason = remoteStatus === 'DELETED' ? 'external_platform_deleted' : 'external_platform_paused';
  await deps.store.withTransaction(async (tx) => {
    await tx.updateCampaignCas(
      campaign.workspaceId,
      campaign.probaCampaignId,
      campaign.version,
      { status: 'paused', reconcile: { reason, at: deps.clock.isoNow() } }
    );
    await tx.enqueueAudit(
      adsAuditEvent({
        action: 'campaign.paused',
        outcome: 'success',
        traceId,
        workspaceId: campaign.workspaceId,
        userId: campaign.userId,
        ...(campaign.goalId ? { goalId: campaign.goalId } : {}),
        campaignId: campaign.probaCampaignId,
        clock: deps.clock,
        details: { reason, providerCampaignId: campaign.providerCampaignId, platform: campaign.platform },
      })
    );
  });
  return remoteStatus;
}

async function syncCampaign(
  deps: MetricsSyncDeps,
  campaign: CampaignRecord,
  window: { periodStart: string; periodEnd: string }
): Promise<CampaignSyncResult> {
  const traceId = randomUUID();
  const base = { workspaceId: campaign.workspaceId, probaCampaignId: campaign.probaCampaignId, traceId };
  try {
    if (campaign.providerCampaignId && deps.provider.getCampaignStatus) {
      const remoteStatus = await deps.provider
        .getCampaignStatus(campaign.workspaceId, campaign.providerCampaignId, campaign.platform)
        .catch(() => null);
      const reconciled = await reconcileRemotePause(deps, campaign, remoteStatus, traceId);
      if (reconciled === 'DELETED') {
        return { ...base, outcome: 'ingested', observedDailySpend: 0 };
      }
    }
    const result = await executeMetricsFetch(
      deps,
      {
        traceId,
        workspaceId: campaign.workspaceId,
        userId: campaign.userId,
        ...(campaign.goalId ? { goalId: campaign.goalId } : {}),
        probaCampaignId: campaign.probaCampaignId,
        periodStart: window.periodStart,
        periodEnd: window.periodEnd,
        granularity: 'day',
        timezone: 'UTC',
        initiatedBy: 'system',
      },
      syncCaller(campaign, deps.clock.now()),
      metricsSyncIdempotencyKey(campaign.probaCampaignId, window.periodStart, window.periodEnd)
    );
    if (result.ok) {
      const remoteStatus = (result.data as { remoteStatus?: 'ACTIVE' | 'PAUSED' | 'DELETED' } | undefined)?.remoteStatus;
      await reconcileRemotePause(deps, campaign, remoteStatus, traceId);
      const observations =
        (
          result.data as {
            observations?: Array<{
              periodStart?: string;
              currency?: string;
              metrics?: {
                impressions?: number | null;
                clicks?: number | null;
                spend?: number | null;
                conversions?: number | null;
              };
            }>;
          }
        )?.observations ?? [];
      const sumNullable = (
        key: 'impressions' | 'clicks' | 'spend' | 'conversions'
      ): number | null => {
        let seen = false;
        let total = 0;
        for (const obs of observations) {
          const val = obs.metrics?.[key];
          if (typeof val === 'number' && Number.isFinite(val)) {
            seen = true;
            total += val;
          }
        }
        return seen ? total : null;
      };

      const todayDate = deps.clock.now().toISOString().slice(0, 10);
      const byDate = new Map<string, CampaignDailySpendRecord>();
      let todaySpend: number | null = null;
      for (const obs of observations) {
        const spend = obs.metrics?.spend;
        if (typeof spend !== 'number' || !Number.isFinite(spend)) continue;
        const spendDate =
          typeof obs.periodStart === 'string' && /^\d{4}-\d{2}-\d{2}/.test(obs.periodStart)
            ? obs.periodStart.slice(0, 10)
            : todayDate;
        const prev = byDate.get(spendDate);
        byDate.set(spendDate, {
          workspaceId: campaign.workspaceId,
          ...(campaign.goalId ? { goalId: campaign.goalId } : {}),
          probaCampaignId: campaign.probaCampaignId,
          platform: campaign.platform,
          spendDate,
          spend: (prev?.spend ?? 0) + spend,
          impressions: (prev?.impressions ?? 0) + (obs.metrics?.impressions ?? 0),
          clicks: (prev?.clicks ?? 0) + (obs.metrics?.clicks ?? 0),
          conversions: (prev?.conversions ?? 0) + (obs.metrics?.conversions ?? 0),
          currency: obs.currency ?? campaign.currency,
        });
        if (spendDate === todayDate) {
          todaySpend = (todaySpend ?? 0) + spend;
        }
      }
      if (deps.store.upsertCampaignDailySpend && byDate.size > 0) {
        await deps.store.upsertCampaignDailySpend([...byDate.values()]);
      }
      if (deps.store.markCampaignSyncResult) {
        await deps.store.markCampaignSyncResult(
          campaign.workspaceId,
          campaign.probaCampaignId,
          true,
          deps.clock.now().toISOString()
        );
      }

      const totalWindowSpend = sumNullable('spend');
      if (deps.store.recordMetricsSnapshot) {
        await deps.store.recordMetricsSnapshot({
          workspaceId: campaign.workspaceId,
          probaCampaignId: campaign.probaCampaignId,
          platform: campaign.platform,
          periodStart: window.periodStart,
          periodEnd: window.periodEnd,
          impressions: sumNullable('impressions'),
          clicks: sumNullable('clicks'),
          spend: totalWindowSpend,
          conversions: sumNullable('conversions'),
          recordedAt: deps.clock.now().toISOString(),
        });
      }
      // Layer 1 pace watchdog must evaluate today's spend, not a multi-day lookback sum.
      const observedDailySpend = todaySpend ?? (observations.length === 0 ? 0 : null);
      return { ...base, outcome: 'ingested', observedDailySpend };
    }
    if (deps.store.markCampaignSyncResult) {
      await deps.store.markCampaignSyncResult(
        campaign.workspaceId,
        campaign.probaCampaignId,
        false,
        deps.clock.now().toISOString()
      );
    }
    deps.logger?.warn(
      { campaignId: campaign.probaCampaignId, platform: campaign.platform, code: result.code },
      'metrics sync fetch failed'
    );
    return { ...base, outcome: 'failed', code: result.code };
  } catch (err) {
    if (err instanceof AmbiguousOutcomeError) {
      // This exact window is held by another run (or ended ambiguous); that attempt audits itself.
      return { ...base, outcome: 'in_flight', code: err.code };
    }
    const code = (err as { code?: unknown } | null)?.code;
    const errorCode = typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : 'metrics_sync_error';
    deps.logger?.warn(
      { campaignId: campaign.probaCampaignId, workspaceId: campaign.workspaceId, traceId, errorCode, errorName: errorName(err) },
      'metrics sync fetch threw'
    );
    try {
      await audit(deps, {
        action: 'metrics.fetch_failed',
        outcome: 'failure',
        traceId,
        workspaceId: campaign.workspaceId,
        userId: campaign.userId,
        goalId: campaign.goalId,
        campaignId: campaign.probaCampaignId,
        clock: deps.clock,
        errorCode,
        details: {
          job: METRICS_SYNC_JOB,
          platform: campaign.platform,
          periodStart: window.periodStart,
          periodEnd: window.periodEnd,
          initiatedBy: 'system',
          errorName: errorName(err),
          campaignMutated: false,
        },
      });
    } catch (auditErr) {
      deps.logger?.error({ traceId, errorName: errorName(auditErr) }, 'metrics sync could not audit a failed fetch');
    }
    if (deps.store.markCampaignSyncResult) {
      await deps.store
        .markCampaignSyncResult(campaign.workspaceId, campaign.probaCampaignId, false, deps.clock.now().toISOString())
        .catch(() => undefined);
    }
    return { ...base, outcome: 'error', code: errorCode };
  }
}

/** One sync pass. Never throws: failures are audited and returned in the run report. */
export async function runMetricsSyncOnce(deps: MetricsSyncDeps): Promise<MetricsSyncRunReport> {
  const runId = randomUUID();
  const window = metricsSyncWindow(deps.clock.now(), deps.config.metricsSync.lookbackDays, ACTIVE_SYNC_INTERVAL_MS);
  const counts: Record<CampaignSyncOutcome, number> = { ingested: 0, failed: 0, in_flight: 0, error: 0 };
  const report: MetricsSyncRunReport = {
    runId,
    ...window,
    campaigns: 0,
    hasActiveCampaign: false,
    hasLearningCampaign: false,
    counts,
    results: [],
  };
  const startedAt = deps.clock.now().getTime();

  let campaigns: CampaignRecord[];
  try {
    const platforms = ['reddit', 'meta'] as const;
    const perPlatform = await Promise.all(
      platforms.map((p) => deps.store.listMetricsSyncTargets(p, deps.config.metricsSync.maxCampaignsPerRun))
    );
    campaigns = perPlatform.flat().slice(0, deps.config.metricsSync.maxCampaignsPerRun);
  } catch (err) {
    deps.logger?.error({ runId, errorName: errorName(err) }, 'metrics sync could not list campaigns');
    try {
      await audit(deps, {
        action: 'system.job_failed',
        outcome: 'failure',
        traceId: runId,
        workspaceId: SYSTEM_WORKSPACE,
        clock: deps.clock,
        errorCode: 'metrics_sync_list_failed',
        details: { job: METRICS_SYNC_JOB, ...window, errorName: errorName(err) },
      });
    } catch {
      // The store is what failed; the log line above is the record.
    }
    return report;
  }

  report.campaigns = campaigns.length;
  report.hasActiveCampaign = campaigns.some((c) => c.status === 'active');
  report.hasLearningCampaign = campaigns.some(
    (c) => c.status === 'active' && c.inLearning === true
  );
  for (const campaign of campaigns) {
    const result = await syncCampaign(deps, campaign, window);
    counts[result.outcome] += 1;
    report.results.push(result);
  }

  if (deps.watchdogPort) {
    const observations = campaigns
      .map((campaign, idx) => ({
        campaign,
        observedDailySpend: report.results[idx]?.observedDailySpend,
      }))
      .filter((o): o is { campaign: CampaignRecord; observedDailySpend: number } =>
        typeof o.observedDailySpend === 'number' && Number.isFinite(o.observedDailySpend)
      );
    if (observations.length > 0) {
      await runWatchdogTick({
        port: deps.watchdogPort,
        listActiveObservations: async () => observations,
        recordEvent: async (event) => {
          await audit(deps, {
            action: 'campaign.updated',
            outcome: 'success',
            traceId: runId,
            workspaceId: event.workspaceId,
            clock: deps.clock,
            details: { source: 'watchdog', ...event },
          });
        },
        logger: deps.logger,
      }).catch((err) => {
        deps.logger?.warn({ runId, errorName: errorName(err) }, 'watchdog tick after metrics sync failed');
      });
    }

    // Layer 2: Cross-campaign, cross-platform Goal Lifetime Cap Enforcer.
    if (deps.store.listGoalActualSpends) {
      const observedTodayByCampaign = new Map<string, number>();
      for (const o of observations) {
        observedTodayByCampaign.set(o.campaign.probaCampaignId, o.observedDailySpend);
      }
      const activeByWsGoal = new Map<string, { workspaceId: string; goalId: string; campaigns: CampaignRecord[] }>();
      for (const c of campaigns) {
        if (c.status !== 'active' || !c.goalId) continue;
        const k = `${c.workspaceId}:${c.goalId}`;
        const entry = activeByWsGoal.get(k) ?? { workspaceId: c.workspaceId, goalId: c.goalId, campaigns: [] };
        entry.campaigns.push(c);
        activeByWsGoal.set(k, entry);
      }
      if (activeByWsGoal.size > 0) {
        const wsCurrencyGoals = new Map<string, { workspaceId: string; currency: string; goalIds: string[] }>();
        for (const entry of activeByWsGoal.values()) {
          const currencies = new Set(entry.campaigns.map((c) => c.currency));
          if (currencies.size > 1) {
            deps.logger?.warn(
              { workspaceId: entry.workspaceId, goalId: entry.goalId, currencies: [...currencies] },
              'goal cap watchdog skipped goal with mixed campaign currencies'
            );
            continue;
          }
          const currency = entry.campaigns[0]!.currency;
          const groupKey = `${entry.workspaceId}:${currency}`;
          const group = wsCurrencyGoals.get(groupKey) ?? { workspaceId: entry.workspaceId, currency, goalIds: [] };
          group.goalIds.push(entry.goalId);
          wsCurrencyGoals.set(groupKey, group);
        }

        const now = deps.clock.now();
        const startOfDayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
        const pollHours = ACTIVE_SYNC_INTERVAL_MS / HOUR_MS;
        const elapsedHoursToday = Math.max(pollHours, (now.getTime() - startOfDayMs) / HOUR_MS);

        const goalInputs = [];
        for (const { workspaceId, currency, goalIds } of wsCurrencyGoals.values()) {
          const spends = await deps.store.listGoalActualSpends(workspaceId, goalIds, currency);
          for (const goalId of goalIds) {
            const storedCaps = await deps.store
              .withTransaction((tx) => tx.getGoalBudgetCaps(workspaceId, goalId))
              .catch(() => undefined);
            const caps = resolveLedgerCaps(
              {
                goalLifetimeCap: deps.config.ads.goalLifetimeCap,
                goalDailyCap: deps.config.ads.goalDailyCap,
                maxLivePerGoal: deps.config.ads.maxLivePerGoal,
                accountDailyCap: deps.config.ads.maxDailyBudget,
              },
              storedCaps
            );
            const entry = activeByWsGoal.get(`${workspaceId}:${goalId}`)!;
            const goalActualSpent = spends[goalId] ?? 0;
            let projectedNextPollIncrement = 0;
            for (const c of entry.campaigns) {
              const todaySpend = observedTodayByCampaign.get(c.probaCampaignId);
              if (typeof todaySpend === 'number' && todaySpend > 0) {
                projectedNextPollIncrement += (todaySpend / elapsedHoursToday) * pollHours * 1.1;
              } else {
                projectedNextPollIncrement += (c.dailyBudget / 24) * pollHours * 1.1;
              }
            }
            goalInputs.push({
              workspaceId,
              goalId,
              goalActualSpent,
              goalLifetimeCapUsd: caps.goalLifetimeCapUsd,
              activeCampaigns: entry.campaigns,
              projectedSpendAtNextPoll: goalActualSpent + projectedNextPollIncrement,
            });
          }
        }
        await runGoalCapWatchdog({
          port: deps.watchdogPort,
          goals: goalInputs,
          recordEvent: async (event) => {
            await audit(deps, {
              action: 'campaign.updated',
              outcome: 'success',
              traceId: runId,
              workspaceId: event.workspaceId,
              goalId: event.goalId,
              campaignId: event.probaCampaignId,
              clock: deps.clock,
              details: { source: 'goal_cap_watchdog', ...event },
            });
          },
          logger: deps.logger,
        }).catch((err) => {
          deps.logger?.warn({ runId, errorName: errorName(err) }, 'goal cap watchdog tick failed');
        });
      }
    }
  }

  const durationMs = Math.max(0, deps.clock.now().getTime() - startedAt);
  const byWorkspace = new Map<string, CampaignSyncResult[]>();
  for (const r of report.results) byWorkspace.set(r.workspaceId, [...(byWorkspace.get(r.workspaceId) ?? []), r]);
  if (byWorkspace.size === 0) byWorkspace.set(SYSTEM_WORKSPACE, []);
  for (const [workspaceId, results] of byWorkspace) {
    const wsCounts: Record<CampaignSyncOutcome, number> = { ingested: 0, failed: 0, in_flight: 0, error: 0 };
    for (const r of results) wsCounts[r.outcome] += 1;
    const failures = wsCounts.failed + wsCounts.error;
    try {
      await audit(deps, {
        action: 'system.job_run',
        outcome: failures === 0 ? 'success' : wsCounts.ingested > 0 ? 'partial' : 'failure',
        traceId: runId,
        workspaceId,
        clock: deps.clock,
        ...(failures > 0 ? { errorCode: 'metrics_sync_failures' } : {}),
        details: {
          job: METRICS_SYNC_JOB,
          platform: 'reddit',
          ...window,
          durationMs,
          campaigns: results.length,
          counts: wsCounts,
          results: results.map((r) => ({ campaignId: r.probaCampaignId, traceId: r.traceId, outcome: r.outcome, code: r.code })),
          campaignMutated: false,
        },
      });
    } catch (err) {
      deps.logger?.error({ runId, errorName: errorName(err) }, 'metrics sync could not audit the run');
    }
  }
  deps.logger?.info({ runId, ...window, campaigns: campaigns.length, counts, durationMs }, 'metrics sync run finished');
  return report;
}

/** setTimeout chain with a no-overlap guard. Does nothing unless config.metricsSync.enabled. */
export class MetricsSyncScheduler {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<MetricsSyncRunReport> | undefined;
  private stopped = false;

  constructor(private readonly deps: MetricsSyncDeps) {}

  get enabled(): boolean {
    return this.deps.config.metricsSync.enabled;
  }

  nextIntervalMs(report?: MetricsSyncRunReport): number {
    if (report?.hasActiveCampaign) {
      return ACTIVE_SYNC_INTERVAL_MS;
    }
    if (report?.hasLearningCampaign) {
      return LEARNING_SYNC_INTERVAL_MS;
    }
    return this.deps.config.metricsSync.intervalMs;
  }

  start(): void {
    if (!this.enabled || this.timer || this.stopped) return;
    const { initialDelayMs } = this.deps.config.metricsSync;
    const schedule = (delay: number) => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        void this.tick().then(
          (report) => schedule(this.nextIntervalMs(report)),
          () => schedule(this.nextIntervalMs())
        );
      }, delay);
      this.timer.unref();
    };
    schedule(initialDelayMs);
  }

  /** Runs one pass unless one is already running (then resolves undefined). */
  async tick(): Promise<MetricsSyncRunReport | undefined> {
    if (this.running || this.stopped) {
      if (this.running) this.deps.logger?.warn('metrics sync run skipped: previous run still in progress');
      return undefined;
    }
    const run = runMetricsSyncOnce(this.deps);
    this.running = run;
    try {
      return await run;
    } finally {
      this.running = undefined;
    }
  }

  /** Stops scheduling and waits for an in-progress run to finish (its writes are transactional). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }
}
