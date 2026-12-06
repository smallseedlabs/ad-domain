import type { AdPlatform } from '../types/http.js';
import type { AdsBillingClaim } from '../types/preflight.js';
import type { HttpTransport } from './http.js';
import type { MetricsFetchOutcome, MetricsFetchQuery } from './metrics.js';
import type { PlatformMinimumsOutcome, ProviderAdapter, ProviderCommand, ProviderOutcome, TargetingResolution } from './port.js';
import type { AdsTargeting } from '../domain/targeting.js';
import { UnconfiguredProvider } from './unconfigured.js';

/**
 * Dispatches ad operations and metrics queries by platform across registered `ProviderAdapter`
 * instances, falling back to `UnconfiguredProvider` for platforms not yet connected.
 */
export class CompositeProviderAdapter implements ProviderAdapter {
  readonly name = 'composite';
  readonly configured = true;
  private readonly fallback = new UnconfiguredProvider();

  constructor(private readonly adapters: Partial<Record<AdPlatform, ProviderAdapter>>) {}

  private pick(platform?: AdPlatform): ProviderAdapter {
    if (platform && this.adapters[platform]) return this.adapters[platform]!;
    return this.adapters.reddit ?? this.fallback;
  }

  connectionState(workspaceId: string, platform?: AdPlatform) {
    return this.pick(platform).connectionState(workspaceId, platform);
  }

  permissionState(workspaceId: string, platform?: AdPlatform) {
    return this.pick(platform).permissionState(workspaceId, platform);
  }

  billingClaim(workspaceId: string, platform?: AdPlatform): Promise<AdsBillingClaim> {
    return this.pick(platform).billingClaim(workspaceId, platform);
  }

  mutate(command: ProviderCommand): Promise<ProviderOutcome> {
    return this.pick(command.platform).mutate(command);
  }

  fetchCampaignMetrics(query: MetricsFetchQuery): Promise<MetricsFetchOutcome> {
    const inferredPlatform =
      (query as MetricsFetchQuery & { platform?: AdPlatform }).platform ??
      (query.providerAccountId.startsWith('act_') ? 'meta' : 'reddit');
    return this.pick(inferredPlatform).fetchCampaignMetrics(query);
  }

  async getCampaignStatus(
    workspaceId: string,
    providerCampaignId: string,
    platform?: AdPlatform
  ): Promise<'ACTIVE' | 'PAUSED' | 'DELETED' | null> {
    const adapter = this.pick(platform);
    return adapter.getCampaignStatus ? adapter.getCampaignStatus(workspaceId, providerCampaignId, platform) : null;
  }

  async resolveTargetingFor(workspaceId: string, platform: AdPlatform, targeting: AdsTargeting | undefined): Promise<TargetingResolution> {
    const adapter = this.adapters[platform];
    if (!adapter) return { ok: false, code: 'provider_unconfigured', message: `${platform} is not connected; targeting cannot be checked` };
    if (!adapter.resolveTargeting) return { ok: true, providerTargeting: {} };
    return adapter.resolveTargeting(workspaceId, targeting);
  }

  async platformMinimumsFor(workspaceId: string, platform: AdPlatform): Promise<PlatformMinimumsOutcome> {
    const adapter = this.adapters[platform];
    if (!adapter) return { ok: false, platform, code: 'provider_unconfigured', message: `${platform} is not connected; its minimums cannot be read` };
    if (!adapter.platformMinimums) {
      return { ok: false, platform, code: 'not_exposed_by_platform_api', message: `${platform} exposes no minimum-budget endpoint in the API Proba uses; look the minimum up from a dated, cited source instead` };
    }
    return adapter.platformMinimums(workspaceId, platform);
  }

  syncAccountMapping(workspaceId: string, platform?: AdPlatform) {
    return this.pick(platform).syncAccountMapping?.(workspaceId, platform) ?? Promise.resolve(undefined);
  }
}

export type { HttpTransport };
