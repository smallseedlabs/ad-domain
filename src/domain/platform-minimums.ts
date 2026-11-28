import type { PlatformMinimumsOutcome, ProviderAdapter } from '../providers/port.js';
import type { AdPlatform } from '../types/http.js';

type Reader = ProviderAdapter & {
  platformMinimumsFor?: (workspaceId: string, platform: AdPlatform) => Promise<PlatformMinimumsOutcome>;
};

/**
 * Read-only: what the platform itself reports as its minimum budgets for the connected account.
 * Never invents a number: a platform with no such endpoint (or no connection) answers ok:false with the reason,
 * and the planner must then cite a dated, sourced fact instead.
 */
export async function readPlatformMinimums(provider: ProviderAdapter, workspaceId: string, platform: AdPlatform): Promise<PlatformMinimumsOutcome> {
  const r = provider as Reader;
  try {
    if (r.platformMinimumsFor) return await r.platformMinimumsFor(workspaceId, platform);
    if (r.platformMinimums) return await r.platformMinimums(workspaceId, platform);
  } catch {
    return { ok: false, platform, code: 'provider_error', message: `${platform} minimum budgets could not be read right now` };
  }
  return { ok: false, platform, code: 'not_exposed_by_platform_api', message: `${platform} exposes no minimum-budget endpoint in the API Proba uses; use a dated, cited source instead` };
}
