import { randomUUID } from 'node:crypto';
import {
  AmbiguousOutcomeError,
  BillingNotReadyError,
  DomainRefusedError,
  IdempotencyConflictError,
  OwnershipError,
  ProviderUnconfiguredError,
  RequestValidationError,
  StaleVersionError,
  WorkspaceScopeError,
} from '../errors.js';
import type { Clock } from '../ports/clock.js';
import type { VerifiedCaller } from '../ports/auth.js';
import type { ProviderAdapter, ProviderMapping } from '../providers/port.js';
import { attributionDetails } from '../providers/attribution.js';
import type { AdsStore, AdsTx, CampaignRecord, CommandRecord } from '../store/port.js';
import { requestFingerprint } from '../store/fingerprint.js';
import type { AdsServiceConfig } from '../types/config.js';
import type { AdsDomainResult, CampaignActionRequest } from '../types/http.js';
import { adsAuditEvent } from '../audit/emit.js';
import { evaluateBillingGate } from './billing.js';
import {
  researchAcceptanceGateFromConfig,
  type ResearchAcceptanceGate,
} from './research-acceptance.js';
import { resolveLedgerCaps, type GoalLedgerCaps } from './ledger.js';
import { parseVerbArgs, spendClassFor, type ParsedAdsArgs } from './verbs.js';
import { withSpendBounds } from './spend-bounds.js';

async function checkActualSpendGuards(
  tx: AdsTx,
  deps: ExecuteDeps,
  workspaceId: string,
  goalId: string,
  requestedLifetimeDelta: number,
  requestedDailyDelta: number,
  caps: GoalLedgerCaps,
  currency: string
): Promise<AdsDomainResult | null> {
  if (tx.getGoalActualSpend) {
    const goalActualSpent = await tx.getGoalActualSpend(workspaceId, goalId, currency);
    if (
      goalActualSpent >= caps.goalLifetimeCapUsd ||
      (requestedLifetimeDelta > 0 && goalActualSpent + requestedLifetimeDelta > caps.goalLifetimeCapUsd)
    ) {
      return fail(
        'goal_lifetime_cap_exceeded',
        `Goal actual spend (${goalActualSpent.toFixed(2)}) plus requested (${requestedLifetimeDelta.toFixed(2)}) exceeds goalLifetimeCapUsd (${caps.goalLifetimeCapUsd}).`
      );
    }
  }
  if (deps.config.ads.maxMonthlySpend !== null && tx.getWorkspaceMonthSpend && requestedDailyDelta > 0) {
    const nowIso = deps.clock.now().toISOString();
    const monthStartDate = `${nowIso.slice(0, 7)}-01`;
    const monthSpend = await tx.getWorkspaceMonthSpend(workspaceId, monthStartDate, currency);
    if (monthSpend + requestedDailyDelta > deps.config.ads.maxMonthlySpend) {
      return fail(
        'budget_cap',
        `Workspace actual month-to-date spend (${monthSpend.toFixed(2)}) plus daily allocation (${requestedDailyDelta.toFixed(2)}) exceeds maxMonthlySpend (${deps.config.ads.maxMonthlySpend}).`
      );
    }
  }
  return null;
}

export interface ExecuteDeps {
  config: AdsServiceConfig;
  store: AdsStore;
  provider: ProviderAdapter;
  clock: Clock;
  researchAcceptance?: ResearchAcceptanceGate;
}

function replay(record: CommandRecord): AdsDomainResult {
  if (record.result) return record.result;
  return {
    ok: false,
    code: 'outcome_ambiguous',
    message: 'previous attempt for this idempotency key has an uncertain outcome; it will not be retried',
  };
}

function fail(code: string, message: string): Extract<AdsDomainResult, { ok: false }> {
  return { ok: false, code, message };
}

function mappingOf(row: CampaignRecord, mapping?: ProviderMapping): AdsDomainResult {
  const deliverable = mapping?.launchKind === 'deliverable_ad' || mapping?.deliverableAd === true || Boolean(row.providerAdId);
  const scaffold = !deliverable && (mapping?.launchKind === 'campaign_ad_group_scaffold' || mapping?.deliverableAd === false);
  return {
    ok: true,
    data: {
      probaCampaignId: row.probaCampaignId,
      version: row.version,
      landingPageUrl: row.landingPageUrl,
      mappings:
        row.provider && row.providerCampaignId
          ? [
              {
                probaCampaignId: row.probaCampaignId,
                provider: row.provider,
                providerCampaignId: row.providerCampaignId,
                providerAdGroupId: row.providerAdGroupId,
                providerAdId: row.providerAdId,
              },
            ]
          : [],
      ...(mapping?.providerStatus ? { providerStatus: mapping.providerStatus } : {}),
      ...(deliverable
        ? {
            providerLaunch: 'deliverable_ad',
            deliverableAd: true,
            clickUrlPushed: true,
          }
        : {}),
      ...(scaffold
        ? {
            providerLaunch: 'campaign_ad_group_scaffold',
            deliverableAd: false,
            clickUrlPushed: false,
            missingProviderEntities: mapping?.missingEntities ?? ['ad', 'creative', 'click_url'],
          }
        : {}),
    },
  };
}

async function requireAccount(tx: AdsTx, workspaceId: string, args: ParsedAdsArgs, platform: CampaignRecord['platform']) {
  const accounts = await tx.listAccounts(workspaceId, platform);
  if (accounts.length === 0) {
    throw new OwnershipError('no provider account is mapped for this workspace and platform');
  }
  if (args.providerAccountId && !accounts.some((a) => a.accountId === args.providerAccountId && a.status === 'ready')) {
    throw new OwnershipError('providerAccountId does not match a ready account mapping for this workspace');
  }
  const ready = accounts.filter((a) => a.status === 'ready');
  if (ready.length === 0) {
    throw new OwnershipError('provider account mapping exists but is not ready');
  }
  if (!args.providerAccountId && ready.length > 1) {
    throw new OwnershipError('multiple provider accounts are mapped; pass the exact account for this campaign');
  }
  return ready[0]!;
}

interface PreparedCommand {
  campaign: CampaignRecord;
  args: ParsedAdsArgs;
  providerAccountId?: string;
}

const inProcessClaims = new Map<string, Promise<AdsDomainResult>>();


async function applyRequestGoalCaps(
  tx: { getGoalBudgetCaps: AdsTx['getGoalBudgetCaps']; setGoalBudgetCaps: AdsTx['setGoalBudgetCaps'] },
  request: CampaignActionRequest,
  deps: ExecuteDeps
): Promise<void> {
  const goalId = request.goalId;
  if (!goalId) return;
  const life = request.goalLifetimeCap;
  const daily = request.goalDailyCap;
  if (!(typeof life === 'number' && life > 0) && !(typeof daily === 'number' && daily > 0)) return;
  const stored = await tx.getGoalBudgetCaps(request.workspaceId, goalId);
  const env = resolveLedgerCaps({ ...deps.config.ads, accountDailyCap: deps.config.ads.maxDailyBudget }, stored);
  const goalLifetimeCapUsd = typeof life === 'number' && life > 0 ? Math.min(env.goalLifetimeCapUsd, life) : env.goalLifetimeCapUsd;
  const goalDailyCapUsd = typeof daily === 'number' && daily > 0
    ? Math.min(env.goalDailyCapUsd, daily, goalLifetimeCapUsd)
    : Math.min(env.goalDailyCapUsd, goalLifetimeCapUsd);
  await tx.setGoalBudgetCaps(request.workspaceId, goalId, {
    goalLifetimeCapUsd,
    goalDailyCapUsd,
    maxLivePerGoal: env.maxLivePerGoal,
  });
}

export async function executeCampaignAction(
  deps: ExecuteDeps,
  request: CampaignActionRequest,
  caller: VerifiedCaller,
  idempotencyKey: string
): Promise<AdsDomainResult> {
  const claimKey = `${request.workspaceId}\n${idempotencyKey}`;
  const pending = inProcessClaims.get(claimKey);
  if (pending) return pending;
  const run = executeOnce(deps, request, caller, idempotencyKey).finally(() => {
    inProcessClaims.delete(claimKey);
  });
  inProcessClaims.set(claimKey, run);
  return run;
}

/**
 * Broker mode: make the workspace's platform account mapping follow the connection chosen in
 * the Marketing section. The connected account becomes the one ready mapping; any other
 * mapping for that platform is marked unauthorized. If the broker cannot be reached, nothing changes.
 */
export async function syncProviderAccount(
  deps: Pick<ExecuteDeps, 'store' | 'provider'>,
  workspaceId: string,
  platform: CampaignRecord['platform'] = 'reddit'
): Promise<void> {
  if (!deps.provider.syncAccountMapping) return;
  if (deps.provider.name !== platform && deps.provider.name !== 'composite') return;
  let current: { accountId: string; connectionId: string } | null | undefined;
  try {
    current = await deps.provider.syncAccountMapping(workspaceId, platform);
  } catch {
    return;
  }
  if (current === undefined) return;
  await deps.store.withTransaction(async (tx) => {
    const rows = await tx.listAccounts(workspaceId, platform);
    for (const row of rows) {
      if (row.accountId !== current?.accountId && row.status === 'ready') {
        await tx.upsertAccount({ ...row, status: 'unauthorized' });
      }
    }
    if (current && !rows.some((r) => r.accountId === current.accountId && r.status === 'ready')) {
      await tx.upsertAccount({ workspaceId, platform, accountId: current.accountId, status: 'ready' });
    }
  });
}

async function executeOnce(
  deps: ExecuteDeps,
  request: CampaignActionRequest,
  caller: VerifiedCaller,
  idempotencyKey: string
): Promise<AdsDomainResult> {
  if (caller.workspaceId && caller.workspaceId !== request.workspaceId) {
    throw new WorkspaceScopeError();
  }
  // G1: creates always carry a lifetime cap and an end date (spend-bounds.ts).
  const args = withSpendBounds(parseVerbArgs(request.verb, request.args), deps.clock.now());
  if (args.verb === 'ads.create_campaign' && !request.goalId) {
    throw new RequestValidationError(
      'goalId is required on ads.create_campaign so research acceptance can be bound; Ads does not invent a goal'
    );
  }
  const spendClass = spendClassFor(args.verb, request.args);
  const fingerprint = requestFingerprint(args.verb, { ...request.args, goalId: request.goalId });

  await syncProviderAccount(deps, request.workspaceId, args.platform ?? 'reddit');

  const prepared = await deps.store.withTransaction(async (tx) => {
    const claim = await tx.claimCommand({
      workspaceId: request.workspaceId,
      idempotencyKey,
      fingerprint,
      verb: args.verb,
      request,
    });

    if (claim.kind === 'existing') {
      if (claim.record.fingerprint !== fingerprint) {
        await tx.enqueueAudit(
          adsAuditEvent({
            action: 'command.rejected',
            outcome: 'denied',
            traceId: request.traceId,
            workspaceId: request.workspaceId,
            userId: request.userId,
            goalId: request.goalId,
            clock: deps.clock,
            errorCode: 'idempotency_conflict',
            details: { verb: args.verb, reason: 'idempotency key reused with different args' },
          })
        );
        throw new IdempotencyConflictError();
      }
      await tx.enqueueAudit(
        adsAuditEvent({
          action: 'command.duplicate',
          outcome: 'success',
          traceId: request.traceId,
          workspaceId: request.workspaceId,
          userId: request.userId,
          goalId: request.goalId,
          campaignId: claim.record.campaignId ?? undefined,
          clock: deps.clock,
          details: { verb: args.verb, status: claim.record.status },
        })
      );
      if (claim.record.status === 'in_flight' || claim.record.status === 'ambiguous' || !claim.record.result) {
        throw new AmbiguousOutcomeError();
      }
      return { kind: 'replay' as const, result: replay(claim.record) };
    }

    await tx.enqueueAudit(
      adsAuditEvent({
        action: 'command.received',
        outcome: 'success',
        traceId: request.traceId,
        workspaceId: request.workspaceId,
        userId: request.userId,
        goalId: request.goalId,
        clock: deps.clock,
        details: { verb: args.verb, spendClass, decisionId: request.decisionId, commandId: request.commandId },
      })
    );

    if (!deps.provider.configured) {
      const result = fail(
        'provider_unconfigured',
        'No provider adapter is configured. The command was not applied as a provider mutation and success is not claimed.'
      );
      await finishRejected(tx, deps, request, idempotencyKey, args, result);
      return { kind: 'done' as const, result };
    }

    if (args.verb === 'ads.create_campaign' && !args.researchAcceptance) {
      const result = fail(
        'provider_prerequisites_missing',
        'researchAcceptance (artifactId, version, inputRevision) is required before create. Ads does not call Hub and does not treat missing research as accepted.'
      );
      await finishRejected(tx, deps, request, idempotencyKey, args, result);
      return { kind: 'done' as const, result };
    }

    if (args.verb === 'ads.create_campaign' && args.researchAcceptance) {
      const gate = deps.researchAcceptance ?? researchAcceptanceGateFromConfig(deps.config);
      const verified = gate.verify({
        binding: args.researchAcceptance,
        workspaceId: request.workspaceId,
        goalId: request.goalId,
        attestation: args.researchAttestation,
        landingPageUrl: args.landingPageUrl,
      });
      if (!verified.ok) {
        const result = fail(verified.code, verified.message);
        await finishRejected(tx, deps, request, idempotencyKey, args, result);
        return { kind: 'done' as const, result };
      }
    }

    const billed = await deps.provider.billingClaim(request.workspaceId, args.platform);
    const gate = evaluateBillingGate({
      claim: billed,
      spendClass,
      dailyBudget: args.dailyBudget,
      currency: args.currency,
      config: deps.config,
    });
    if (!gate.ok) {
      const result = fail('billing_not_ready', gate.message ?? 'billing is not ready');
      await finishRejected(tx, deps, request, idempotencyKey, args, result);
      return { kind: 'done' as const, result };
    }

    await applyRequestGoalCaps(tx, request, deps);
    let campaign: CampaignRecord;
    try {
      if (args.verb === 'ads.create_campaign') {
        const account = await requireAccount(tx, request.workspaceId, args, args.platform!);
        const probaCampaignId = randomUUID();
        const goalId = request.goalId!;
        const dailyAllocationUsd = args.dailyBudget!;
        const lifetimeAllocationUsd =
          (args as { lifetimeBudget?: number }).lifetimeBudget ?? dailyAllocationUsd;
        const storedCaps = await tx.getGoalBudgetCaps(request.workspaceId, goalId);
        const caps = resolveLedgerCaps(
          { ...deps.config.ads, accountDailyCap: deps.config.ads.maxDailyBudget },
          storedCaps
        );
        const actualGuard = await checkActualSpendGuards(
          tx,
          deps,
          request.workspaceId,
          goalId,
          lifetimeAllocationUsd,
          dailyAllocationUsd,
          caps,
          args.currency!
        );
        if (actualGuard) {
          await finishRejected(tx, deps, request, idempotencyKey, args, actualGuard);
          return { kind: 'done' as const, result: actualGuard };
        }
        const ledgerCheck = await tx.reserveGoalBudget({
          workspaceId: request.workspaceId,
          goalId,
          campaignId: probaCampaignId,
          platform: args.platform!,
          idempotencyKey,
          lifetimeAllocationUsd,
          dailyAllocationUsd,
          currency: args.currency!,
          nowIso: deps.clock.now().toISOString(),
          isNewLiveCampaign: true,
          caps,
        });
        if (!ledgerCheck.ok) {
          const result = fail(ledgerCheck.code, ledgerCheck.message);
          await finishRejected(tx, deps, request, idempotencyKey, args, result);
          return { kind: 'done' as const, result };
        }
        campaign = {
          workspaceId: request.workspaceId,
          probaCampaignId,
          userId: request.userId,
          goalId: request.goalId,
          name: args.name!,
          landingPageUrl: args.landingPageUrl!,
          dailyBudget: args.dailyBudget!,
          currency: args.currency!,
          platform: args.platform!,
          status: 'draft',
          version: 1,
          lockCommandKey: idempotencyKey,
          providerAccountId: account.accountId,
        };
        await tx.insertCampaign(campaign);
      } else {
        const existing = await tx.lockCampaign(request.workspaceId, args.probaCampaignId!);
        if (!existing) throw new OwnershipError('campaign is not in this workspace');
        if (existing.userId !== request.userId) throw new OwnershipError('campaign is not owned by this user');
        if (existing.lockCommandKey && existing.lockCommandKey !== idempotencyKey) {
          throw new DomainRefusedError('campaign_busy', 'another command holds this campaign; not retrying a side effect');
        }
        if (args.expectedVersion !== undefined && existing.version !== args.expectedVersion) {
          throw new StaleVersionError();
        }
        if (args.providerAccountId && existing.providerAccountId && args.providerAccountId !== existing.providerAccountId) {
          throw new OwnershipError('command targets a different provider account than this campaign mapping');
        }
        if (
          args.verb === 'ads.update_campaign' &&
          typeof args.dailyBudget === 'number' &&
          args.dailyBudget > existing.dailyBudget
        ) {
          const goalId = existing.goalId ?? request.goalId;
          if (!goalId) {
            const result = fail('goal_required', 'a budget increase needs the campaign goal; Ads never pools spend into a default goal');
            await finishRejected(tx, deps, request, idempotencyKey, args, result);
            return { kind: 'done' as const, result };
          }
          const dailyDelta = args.dailyBudget - existing.dailyBudget;
          const storedCaps = await tx.getGoalBudgetCaps(request.workspaceId, goalId);
          const caps = resolveLedgerCaps(
            { ...deps.config.ads, accountDailyCap: deps.config.ads.maxDailyBudget },
            storedCaps
          );
          const actualGuard = await checkActualSpendGuards(
            tx,
            deps,
            request.workspaceId,
            goalId,
            dailyDelta,
            dailyDelta,
            caps,
            existing.currency
          );
          if (actualGuard) {
            await finishRejected(tx, deps, request, idempotencyKey, args, actualGuard);
            return { kind: 'done' as const, result: actualGuard };
          }
          const ledgerCheck = await tx.reserveGoalBudget({
            workspaceId: request.workspaceId,
            goalId,
            campaignId: existing.probaCampaignId,
            platform: existing.platform,
            idempotencyKey,
            lifetimeAllocationUsd: dailyDelta,
            dailyAllocationUsd: dailyDelta,
            currency: existing.currency,
            nowIso: deps.clock.now().toISOString(),
            isNewLiveCampaign: false,
            caps,
          });
          if (!ledgerCheck.ok) {
            const result = fail(ledgerCheck.code, ledgerCheck.message);
            await finishRejected(tx, deps, request, idempotencyKey, args, result);
            return { kind: 'done' as const, result };
          }
        }
        if (args.verb === 'ads.resume_campaign') {
          // A pause freed this campaign's daily allocation; resuming takes it back under the same caps.
          const goalId = existing.goalId ?? request.goalId;
          const held = await tx.campaignReservedDaily(request.workspaceId, existing.probaCampaignId);
          const need = Math.round((existing.dailyBudget - held) * 10000) / 10000;
          if (need > 0) {
            if (!goalId) {
              const result = fail('goal_required', 'resuming needs the campaign goal; Ads never pools spend into a default goal');
              await finishRejected(tx, deps, request, idempotencyKey, args, result);
              return { kind: 'done' as const, result };
            }
            const storedCaps = await tx.getGoalBudgetCaps(request.workspaceId, goalId);
            const caps = resolveLedgerCaps({ ...deps.config.ads, accountDailyCap: deps.config.ads.maxDailyBudget }, storedCaps);
            const actualGuard = await checkActualSpendGuards(tx, deps, request.workspaceId, goalId, 0, need, caps, existing.currency);
            if (actualGuard) {
              await finishRejected(tx, deps, request, idempotencyKey, args, actualGuard);
              return { kind: 'done' as const, result: actualGuard };
            }
            const ledgerCheck = await tx.reserveGoalBudget({
              workspaceId: request.workspaceId,
              goalId,
              campaignId: existing.probaCampaignId,
              platform: existing.platform,
              idempotencyKey,
              lifetimeAllocationUsd: 0,
              dailyAllocationUsd: need,
              currency: existing.currency,
              nowIso: deps.clock.now().toISOString(),
              isNewLiveCampaign: false,
              caps,
            });
            if (!ledgerCheck.ok) {
              const result = fail(ledgerCheck.code, ledgerCheck.message);
              await finishRejected(tx, deps, request, idempotencyKey, args, result);
              return { kind: 'done' as const, result };
            }
          }
        }
        campaign = existing;
      }
    } catch (err) {
      const result = domainFail(err);
      await finishRejected(tx, deps, request, idempotencyKey, args, result);
      return { kind: 'done' as const, result };
    }

    await tx.enqueueAudit(
      adsAuditEvent({
        action: 'command.accepted',
        outcome: 'success',
        traceId: request.traceId,
        workspaceId: request.workspaceId,
        userId: request.userId,
        goalId: request.goalId,
        campaignId: campaign.probaCampaignId,
        clock: deps.clock,
        details: { verb: args.verb, version: campaign.version },
      })
    );
    await tx.markInFlight(request.workspaceId, idempotencyKey, campaign.probaCampaignId);
    return {
      kind: 'dispatch' as const,
      prepared: { campaign, args, providerAccountId: campaign.providerAccountId } satisfies PreparedCommand,
    };
  });

  if (prepared.kind === 'replay' || prepared.kind === 'done') return prepared.result;

  const { campaign, args: parsed } = prepared.prepared;
  const outcome = await deps.provider.mutate({
    workspaceId: request.workspaceId,
    userId: request.userId,
    initiatedBy: request.initiatedBy ?? 'user',
    verb: parsed.verb,
    args: parsed,
    platform: campaign.platform,
    probaCampaignId: campaign.probaCampaignId,
    landingPageUrl: parsed.landingPageUrl ?? campaign.landingPageUrl,
    providerAccountId: prepared.prepared.providerAccountId ?? campaign.providerAccountId,
    providerCampaignId: campaign.providerCampaignId,
    providerAdGroupId: campaign.providerAdGroupId,
    providerAdId: campaign.providerAdId,
    currency: parsed.currency ?? campaign.currency,
  });

  return deps.store.withTransaction(async (tx) => {
    const current = await tx.lockCampaign(request.workspaceId, campaign.probaCampaignId);
    if (!current) {
      const result = fail('outcome_ambiguous', 'campaign disappeared after provider dispatch; not retried');
      await tx.completeCommand({
        workspaceId: request.workspaceId,
        idempotencyKey,
        status: 'ambiguous',
        result,
        campaignId: campaign.probaCampaignId,
      });
      throw new AmbiguousOutcomeError(result.message);
    }

    if (outcome.kind === 'unconfigured') {
      const result = fail('provider_unconfigured', outcome.message);
      await tx.completeCommand({
        workspaceId: request.workspaceId,
        idempotencyKey,
        status: 'failed',
        result,
        campaignId: current.probaCampaignId,
      });
      return result;
    }

    if (outcome.kind === 'ambiguous') {
      const updated = await tx.updateCampaignCas(request.workspaceId, current.probaCampaignId, current.version, {
        status: 'ambiguous',
        lockCommandKey: null,
        reconcile: { reason: outcome.message, at: deps.clock.isoNow(), verb: parsed.verb },
      });
      if (!updated) throw new StaleVersionError();
      const result = fail('outcome_ambiguous', outcome.message);
      await tx.completeCommand({
        workspaceId: request.workspaceId,
        idempotencyKey,
        status: 'ambiguous',
        result,
        campaignId: current.probaCampaignId,
      });
      await tx.enqueueAudit(
        adsAuditEvent({
          action: 'campaign.sync_failed',
          outcome: 'failure',
          traceId: request.traceId,
          workspaceId: request.workspaceId,
          userId: request.userId,
          campaignId: current.probaCampaignId,
          clock: deps.clock,
          errorCode: 'outcome_ambiguous',
          details: {
            verb: parsed.verb,
            note: 'uncertain outcome persisted; command will not be replayed',
            ...attributionDetails(request.initiatedBy, outcome.attribution),
          },
        })
      );
      throw new AmbiguousOutcomeError(outcome.message);
    }

    if (outcome.kind === 'refused') {
      const result = fail(outcome.code, outcome.message);
      await tx.enqueueAudit(
        adsAuditEvent({
          action: 'command.rejected',
          outcome: 'failure',
          traceId: request.traceId,
          workspaceId: request.workspaceId,
          userId: request.userId,
          campaignId: current.probaCampaignId,
          clock: deps.clock,
          errorCode: outcome.code,
          details: {
            verb: parsed.verb,
            refusedBy: 'provider',
            ...attributionDetails(request.initiatedBy, outcome.attribution),
            ...(outcome.details ?? {}),
          },
        })
      );
      await tx.updateCampaignCas(request.workspaceId, current.probaCampaignId, current.version, {
        lockCommandKey: null,
        status: current.status,
      });
      await tx.releaseGoalBudget({
        workspaceId: request.workspaceId,
        goalId: current.goalId ?? request.goalId ?? 'default',
        campaignId: current.probaCampaignId,
        idempotencyKey,
        nowIso: deps.clock.now().toISOString(),
      });
      await tx.completeCommand({
        workspaceId: request.workspaceId,
        idempotencyKey,
        status: 'failed',
        result,
        campaignId: current.probaCampaignId,
      });
      return result;
    }

    const deliverable =
      parsed.verb === 'ads.create_campaign' &&
      (outcome.mapping.launchKind === 'deliverable_ad' || outcome.mapping.deliverableAd === true);
    const scaffoldOnly =
      parsed.verb === 'ads.create_campaign' &&
      !deliverable &&
      (outcome.mapping.launchKind === 'campaign_ad_group_scaffold' || outcome.mapping.deliverableAd === false);
    const nextStatus =
      parsed.verb === 'ads.pause_campaign' ? 'paused' : scaffoldOnly ? 'draft' : 'active';
    const campaignAction =
      parsed.verb === 'ads.create_campaign'
        ? deliverable
          ? 'campaign.launched'
          : 'campaign.created'
        : parsed.verb === 'ads.pause_campaign'
          ? 'campaign.paused'
          : parsed.verb === 'ads.resume_campaign'
            ? 'campaign.resumed'
            : parsed.dailyBudget !== undefined
              ? 'campaign.budget_changed'
              : 'campaign.synced';

    const updated = await tx.updateCampaignCas(request.workspaceId, current.probaCampaignId, current.version, {
      name: parsed.name ?? current.name,
      landingPageUrl: parsed.landingPageUrl ?? current.landingPageUrl,
      dailyBudget: parsed.dailyBudget ?? current.dailyBudget,
      status: nextStatus,
      lockCommandKey: null,
      provider: outcome.mapping.provider,
      providerAccountId: outcome.mapping.providerAccountId,
      providerCampaignId: outcome.mapping.providerCampaignId,
      providerAdGroupId: outcome.mapping.providerAdGroupId,
      providerAdId: outcome.mapping.providerAdId,
      reconcile: null,
    });
    if (!updated) throw new StaleVersionError();
    // Provider confirmed a cut or a pause: free the daily allocation it no longer uses, so a raise on another cell
    // fits under the same goal/account daily caps. Lifetime stays reserved; a resume re-reserves under the caps.
    const freedDaily =
      parsed.verb === 'ads.pause_campaign'
        ? current.dailyBudget
        : parsed.verb === 'ads.update_campaign' && typeof parsed.dailyBudget === 'number' && parsed.dailyBudget < current.dailyBudget
          ? current.dailyBudget - parsed.dailyBudget
          : 0;
    const freeGoalId = current.goalId ?? request.goalId;
    if (freedDaily > 0 && freeGoalId) {
      const held = await tx.campaignReservedDaily(request.workspaceId, current.probaCampaignId);
      const todayUtc = deps.clock.now().toISOString().slice(0, 10);
      const todaySpend = tx.getCampaignTodaySpend
        ? await tx.getCampaignTodaySpend(request.workspaceId, current.probaCampaignId, todayUtc)
        : 0;
      const free = Math.round(Math.max(0, Math.min(freedDaily, held) - todaySpend) * 10000) / 10000;
      if (free > 0) {
        await tx.freeGoalDaily({
          workspaceId: request.workspaceId,
          goalId: freeGoalId,
          campaignId: current.probaCampaignId,
          platform: current.platform,
          idempotencyKey,
          dailyFreeUsd: free,
          currency: current.currency,
          nowIso: deps.clock.now().toISOString(),
        });
      }
    }
    const result = mappingOf(updated, outcome.mapping);
    await tx.completeCommand({
      workspaceId: request.workspaceId,
      idempotencyKey,
      status: 'succeeded',
      result,
      campaignId: updated.probaCampaignId,
    });
    await tx.enqueueAudit(
      adsAuditEvent({
        action: campaignAction,
        outcome: 'success',
        traceId: request.traceId,
        workspaceId: request.workspaceId,
        userId: request.userId,
        goalId: request.goalId,
        campaignId: updated.probaCampaignId,
        clock: deps.clock,
        details: {
          verb: parsed.verb,
          version: updated.version,
          platform: updated.platform,
          ...(updated.providerAccountId ? { accountId: updated.providerAccountId, providerAccountId: updated.providerAccountId } : {}),
          ...(updated.providerCampaignId ? { providerCampaignId: updated.providerCampaignId } : {}),
          ...attributionDetails(request.initiatedBy, outcome.attribution),
          landingPageUrlLength: updated.landingPageUrl.length,
          ...(deliverable
            ? {
                providerLaunch: 'deliverable_ad',
                deliverableAd: true,
                clickUrlPushed: true,
              }
            : {}),
          ...(scaffoldOnly
            ? {
                providerLaunch: 'campaign_ad_group_scaffold',
                deliverableAd: false,
                clickUrlPushed: false,
              }
            : {}),
        },
      })
    );
    await tx.enqueueAudit(
      adsAuditEvent({
        action: 'command.processed',
        outcome: 'success',
        traceId: request.traceId,
        workspaceId: request.workspaceId,
        userId: request.userId,
        campaignId: updated.probaCampaignId,
        clock: deps.clock,
        details: { verb: parsed.verb, version: updated.version, ...attributionDetails(request.initiatedBy, outcome.attribution) },
      })
    );
    return result;
  });
}

async function finishRejected(
  tx: AdsTx,
  deps: ExecuteDeps,
  request: CampaignActionRequest,
  idempotencyKey: string,
  args: ParsedAdsArgs,
  result: AdsDomainResult
): Promise<void> {
  await tx.completeCommand({
    workspaceId: request.workspaceId,
    idempotencyKey,
    status: 'failed',
    result,
  });
  await tx.enqueueAudit(
    adsAuditEvent({
      action: 'command.rejected',
      outcome: 'failure',
      traceId: request.traceId,
      workspaceId: request.workspaceId,
      userId: request.userId,
      clock: deps.clock,
      errorCode: result.ok ? undefined : result.code,
      details: { verb: args.verb },
    })
  );
}

function domainFail(err: unknown): AdsDomainResult {
  if (
    err instanceof BillingNotReadyError ||
    err instanceof OwnershipError ||
    err instanceof StaleVersionError ||
    err instanceof RequestValidationError ||
    err instanceof DomainRefusedError ||
    err instanceof ProviderUnconfiguredError
  ) {
    return fail(err.code, err.message);
  }
  return fail('command_failed', err instanceof Error ? err.message : 'command failed');
}
