import { describe, expect, it } from 'vitest';
import { RequestValidationError } from '../errors.js';
import { MetaAdsAdapter } from '../providers/meta/adapter.js';
import { ScriptedHttpTransport } from '../providers/scripted-http.js';
import type { ProviderCommand } from '../providers/port.js';
import { assertTargetingSupported, parseAdsTargeting, TARGETING_FIELDS_BY_PLATFORM } from './targeting.js';
import { validateCampaign } from './validate.js';
import { parseVerbArgs } from './verbs.js';
import { FakeProvider } from '../providers/fake.js';

const createArgs = (targeting: Record<string, unknown>, platform = 'meta') => ({
  name: 'Any goal',
  landingPageUrl: 'https://example.com/page',
  dailyBudget: 5,
  currency: 'GBP',
  platform,
  creative: { type: 'IMAGE', headline: 'H', body: 'B', mediaUrl: 'https://example.com/a.png' },
  targeting,
});

function metaCommand(targeting: Record<string, unknown>): ProviderCommand {
  return {
    workspaceId: 'ws_1',
    userId: 'u_1',
    verb: 'ads.create_campaign',
    platform: 'meta',
    probaCampaignId: 'pc_1',
    args: {
      verb: 'ads.create_campaign',
      name: 'Any goal',
      landingPageUrl: 'https://example.com/page',
      dailyBudget: 5,
      lifetimeBudget: 35,
      schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
      currency: 'GBP',
      platform: 'meta',
      targeting: targeting as never,
      creative: { type: 'IMAGE', headline: 'H', body: 'B', mediaUrl: 'https://example.com/a.png' },
    },
  };
}

describe('targeting contract: approved targeting is applied exactly or refused', () => {
  it('accepts age bounds and refuses ageMax below ageMin', () => {
    expect(parseAdsTargeting({ geolocations: ['GB'], ageMin: 18, ageMax: 44 })).toMatchObject({ ageMin: 18, ageMax: 44 });
    expect(() => parseAdsTargeting({ ageMin: 40, ageMax: 30 })).toThrow(RequestValidationError);
    expect(() => parseAdsTargeting({ ageMin: 12 })).toThrow(RequestValidationError);
  });

  it('refuses unknown keys and lowercase language codes', () => {
    expect(() => parseAdsTargeting({ cellHypothesis: 'x' })).toThrow(RequestValidationError);
    expect(() => parseAdsTargeting({ languages: ['en'] })).toThrow(RequestValidationError);
  });

  it('refuses any field the platform adapter would not send', () => {
    for (const platform of ['meta', 'reddit'] as const) {
      const allowed = new Set<string>(TARGETING_FIELDS_BY_PLATFORM[platform]);
      const notSent = ['communities', 'keywords', 'platforms', 'ageMin', 'interests', 'languages', 'locations'].filter((k) => !allowed.has(k));
      for (const field of notSent) {
        const value = field === 'ageMin' ? 20 : field === 'platforms' ? ['ALL'] : field === 'locations' ? ['FEED'] : ['x'];
        expect(() => assertTargetingSupported(platform, { [field]: value } as never), `${platform}.${field}`).toThrow(RequestValidationError);
      }
    }
  });

  it('refuses non-ISO Meta geolocations and unmapped Reddit interests instead of dropping them', () => {
    expect(() => assertTargetingSupported('meta', { geolocations: ['London'] })).toThrow(/ISO-2/);
    expect(() => assertTargetingSupported('reddit', { interests: ['not a reddit interest'] })).toThrow(/not available on reddit/);
  });

  it('Meta create sends every requested field (countries, ages, interests, locales) or refuses with no writes', async () => {
    const ok = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_1', account_status: 1, currency: 'GBP' } },
      { status: 200, body: { data: [{ id: 'page_1', name: 'P' }] } },
      { status: 200, body: { data: [{ id: '600', name: 'Travel' }] } },
      { status: 200, body: { data: [{ key: 24, name: 'English (UK)' }, { key: 6, name: 'English (US)' }, { key: 9, name: 'French' }] } },
      { status: 200, body: { images: { a: { hash: 'h' } } } },
      { status: 200, body: { id: 'c' } },
      { status: 200, body: { id: 's' } },
      { status: 200, body: { id: 'cr' } },
      { status: 200, body: { id: 'ad' } },
    ]);
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_1' }, ok);
    const res = await adapter.mutate(metaCommand({ geolocations: ['GB'], ageMin: 18, ageMax: 44, interests: ['Travel'], languages: ['EN'] }));
    expect(res.kind).toBe('success');
    const adSet = JSON.parse(ok.calls.find((c) => c.url.includes('/adsets'))!.body ?? '{}');
    expect(adSet.targeting).toEqual({
      geo_locations: { countries: ['GB'] },
      targeting_automation: { advantage_audience: 0 },
      age_min: 18,
      age_max: 44,
      flexible_spec: [{ interests: [{ id: '600', name: 'Travel' }] }],
      locales: [24, 6],
    });

    const unresolved = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_1', account_status: 1, currency: 'GBP' } },
      { status: 200, body: { data: [{ id: 'page_1', name: 'P' }] } },
      { status: 200, body: { data: [] } },
    ]);
    const refused = await new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_1' }, unresolved).mutate(
      metaCommand({ geolocations: ['GB'], interests: ['Nothing matches'] })
    );
    expect(refused).toMatchObject({ kind: 'refused', code: 'targeting_unresolved' });
    expect(unresolved.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('a refused ad set is never retried with narrower targeting', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_1', account_status: 1, currency: 'GBP' } },
      { status: 200, body: { data: [{ id: 'page_1', name: 'P' }] } },
      { status: 200, body: { images: { a: { hash: 'h' } } } },
      { status: 200, body: { id: 'c' } },
      { status: 400, body: { error: { message: 'Invalid age' } } },
      { status: 200, body: { success: true } },
    ]);
    const res = await new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_1' }, http).mutate(
      metaCommand({ geolocations: ['GB'], ageMin: 18, ageMax: 44 })
    );
    expect(res.kind).toBe('refused');
    expect(http.calls.filter((c) => c.url.includes('/adsets'))).toHaveLength(1);
  });

  it('validate uses the create parser: refuses what create would refuse, before any approval', async () => {
    const provider = new FakeProvider();
    expect(await validateCampaign(provider, { workspaceId: 'ws', args: createArgs({ geolocations: ['GB'], languages: ['en'] }) })).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(await validateCampaign(provider, { workspaceId: 'ws', args: createArgs({ geolocations: ['GB'], ageMin: 18, cellHypothesis: 'x' }) })).toMatchObject({ ok: false });
    expect(await validateCampaign(provider, { workspaceId: 'ws', args: createArgs({ geolocations: ['GB'], ageMin: 18 }, 'reddit') })).toMatchObject({ ok: false });
    expect(await validateCampaign(provider, { workspaceId: 'ws', platform: 'meta', targeting: { geolocations: ['GB'], ageMin: 18, ageMax: 44, languages: ['EN'] } })).toMatchObject({ ok: true, platform: 'meta' });
  });

  it('validate accepts a valid create exactly as the brain proposes it, before the gateway attaches the research binding', async () => {
    const provider = new FakeProvider();
    // What the gateway sends pre-approval: no researchAcceptance (attached only when the approved create executes).
    expect(await validateCampaign(provider, { workspaceId: 'ws', args: createArgs({ geolocations: ['GB'], ageMin: 18, ageMax: 44, languages: ['EN'] }) })).toMatchObject({ ok: true, platform: 'meta' });
    expect(await validateCampaign(provider, { workspaceId: 'ws', args: createArgs({ geolocations: ['GB'], communities: ['london'], languages: ['EN'] }, 'reddit') })).toMatchObject({ ok: true, platform: 'reddit' });
    // Still strict on every other field.
    expect(await validateCampaign(provider, { workspaceId: 'ws', args: { ...createArgs({ geolocations: ['GB'] }), surprise: 1 } })).toMatchObject({ ok: false });
  });

  it('executing a create still requires the research binding', () => {
    expect(() => parseVerbArgs('ads.create_campaign', createArgs({ geolocations: ['GB'] }))).toThrow(RequestValidationError);
  });
});
