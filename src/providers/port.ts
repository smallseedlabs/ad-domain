import type { AdPlatform } from '../types/http.js';
import type { AdsBillingClaim } from '../types/preflight.js';
import type { ParsedAdsArgs } from '../domain/verbs.js';
import type { MetricsFetchOutcome, MetricsFetchQuery } from './metrics.js';

export interface ProviderMapping {
  provider: AdPlatform;
  providerCampaignId: string;
  providerAdGroupId?: string;
  providerAdId?: string;
  providerAccountId?: string;
  /** Present when the adapter created only campaign/ad-group entities, not a deliverable ad. */
  launchKind?: 'campaign_ad_group_scaffold' | 'deliverable_ad';
  deliverableAd?: boolean;
  clickUrlPushed?: boolean;
  missingEntities?: readonly string[];
  /** Provider-side status right after this command (creates are always PAUSED). */
  providerStatus?: 'PAUSED' | 'ACTIVE';
}

/**
 * Which credential a provider call ran on: recorded on audit events so every campaign
 * action and metrics pull is traceable to the provider connection and account it used.
 * Never contains a token.
 */
export interface ProviderAttribution {
  source: 'broker' | 'file';
  providerAccountId: string;
  /** Hub platform connection id (broker only). */
  connectionId?: string;
  /** Hub user who connected the provider account (broker only). */
  connectedBy?: string;
}

/** Platform constraint learned from an error response. */
export interface LearnedConstraint {
  platform: AdPlatform;
  field: string;
  value: number;
  currency?: string;
  source: 'platform_error';
  observedAt: string;
}

export type ProviderOutcome = (
  | { kind: 'success'; mapping: ProviderMapping; learnedConstraints?: LearnedConstraint[] }
  | { kind: 'refused'; code: string; message: string; details?: Record<string, unknown>; learnedConstraints?: LearnedConstraint[] }
  | { kind: 'ambiguous'; code: string; message: string }
  | { kind: 'unconfigured'; message: string }
) & { attribution?: ProviderAttribution };

/** user: an owner action or approval; policy: an owner-delegated action policy; system: Ads itself. */
export type ActionInitiator = 'user' | 'policy' | 'system';

export interface ProviderCommand {
  workspaceId: string;
  userId: string;
  verb: ParsedAdsArgs['verb'];
  args: ParsedAdsArgs;
  platform: AdPlatform;
  probaCampaignId: string;
  landingPageUrl?: string;
  providerAccountId?: string;
  providerCampaignId?: string;
  providerAdGroupId?: string;
  providerAdId?: string;
  currency?: string;
  initiatedBy?: ActionInitiator;
}

/** Provider-ready targeting, resolved with read-only calls, or why it cannot be applied exactly. */
export type TargetingResolution =
  | { ok: true; providerTargeting: Record<string, unknown> }
  | { ok: false; code: string; message: string };

/**
 * Minimum budgets a platform reports for the connected ad account, read-only.
 * Amounts are in major units of `currency`, per ad set per day, keyed by the platform's own field names.
 * Which field applies depends on the objective / billing event; the planner (the brain) chooses, we do not.
 */
export type PlatformMinimumsOutcome =
  | { ok: true; platform: AdPlatform; currency: string; source: 'platform_api'; endpoint: string; asOf: string; unit: string; fields: Record<string, number> }
  | { ok: false; platform: AdPlatform; code: string; message: string };

export interface ProviderAdapter {
  readonly name: string;
  readonly configured: boolean;
  mutate(command: ProviderCommand): Promise<ProviderOutcome>;
  connectionState(workspaceId: string, platform?: AdPlatform): Promise<{
    state: 'ready' | 'missing' | 'unauthorized' | 'unknown' | 'unavailable';
    platform?: AdPlatform;
    message?: string;
    accountId?: string;
  }>;
  permissionState(workspaceId: string, platform?: AdPlatform): Promise<{
    state: 'ready' | 'unauthorized' | 'unknown' | 'unavailable';
    actions?: string[];
    message?: string;
  }>;
  billingClaim(workspaceId: string, platform?: AdPlatform): Promise<AdsBillingClaim>;
  /**
   * Read-only: turn Ads targeting into the exact provider targeting a create would send, or refuse.
   * Never writes. Absent = the platform needs no provider lookup (static validation is enough).
   */
  resolveTargeting?(workspaceId: string, targeting: import('../domain/targeting.js').AdsTargeting | undefined): Promise<TargetingResolution>;
  /** Read-only: the minimum budgets the platform itself reports for the connected account. Absent = the platform exposes none via API. */
  platformMinimums?(workspaceId: string, platform?: AdPlatform): Promise<PlatformMinimumsOutcome>;
  /** Read-only metrics pull. Must not create/pause/resume/update campaigns. */
  fetchCampaignMetrics(query: MetricsFetchQuery): Promise<MetricsFetchOutcome>;
  /**
   * Read-only remote status check used by metrics-sync to reconcile external deletions/pauses
   * on the ad platform back into Ads' local campaign status and budget ledger.
   */
  getCampaignStatus?(
    workspaceId: string,
    providerCampaignId: string,
    platform?: AdPlatform
  ): Promise<'ACTIVE' | 'PAUSED' | 'DELETED' | null>;
  /**
   * Broker-backed adapters: the account the workspace's connection is on right now.
   * null = not connected / no account chosen (mappings are marked disconnected);
   * undefined = unknown right now (mappings are left unchanged).
   */
  syncAccountMapping?(
    workspaceId: string,
    platform?: AdPlatform
  ): Promise<{ accountId: string; connectionId: string } | null | undefined>;
}
