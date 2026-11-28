import { RequestValidationError } from '../errors.js';
import type { ProviderAdapter, TargetingResolution } from '../providers/port.js';
import type { AdPlatform } from '../types/http.js';
import { assertTargetingSupported, parseAdsTargeting, type AdsTargeting } from './targeting.js';
import { parseVerbArgs } from './verbs.js';

export type CampaignValidation =
  | { ok: true; platform: AdPlatform; providerTargeting: Record<string, unknown> }
  | { ok: false; code: string; message: string };

type Resolver = ProviderAdapter & {
  resolveTargetingFor?(workspaceId: string, platform: AdPlatform, targeting: AdsTargeting | undefined): Promise<TargetingResolution>;
};

/**
 * Read-only check that a create (or just its targeting) would be applied exactly as given: the same
 * parser and platform rules as create, plus the provider's own lookups (no writes, no ledger).
 * The gateway runs this before it asks the operator to approve, so an approval is never spent on
 * arguments Ads would refuse or narrow.
 */
export async function validateCampaign(
  provider: ProviderAdapter,
  input: { workspaceId: string; args?: Record<string, unknown>; platform?: AdPlatform; targeting?: unknown }
): Promise<CampaignValidation> {
  let platform: AdPlatform | undefined;
  let targeting: AdsTargeting | undefined;
  try {
    if (input.args) {
      const parsed = parseVerbArgs('ads.create_campaign', input.args, { preApproval: true });
      platform = parsed.platform;
      targeting = parsed.targeting;
    } else {
      platform = input.platform;
      targeting = parseAdsTargeting(input.targeting);
      assertTargetingSupported(platform, targeting);
    }
  } catch (err) {
    if (err instanceof RequestValidationError) return { ok: false, code: 'invalid_request', message: err.message };
    throw err;
  }
  if (!platform) return { ok: false, code: 'invalid_request', message: 'platform is required' };
  const r = provider as Resolver;
  const resolution: TargetingResolution = r.resolveTargetingFor
    ? await r.resolveTargetingFor(input.workspaceId, platform, targeting)
    : r.resolveTargeting
      ? await r.resolveTargeting(input.workspaceId, targeting)
      : { ok: true, providerTargeting: {} };
  if (!resolution.ok) return resolution;
  return { ok: true, platform, providerTargeting: resolution.providerTargeting };
}
