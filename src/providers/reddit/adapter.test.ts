import { describe, expect, it } from 'vitest';
import { ScriptedHttpTransport } from '../scripted-http.js';
import { RedditAdsAdapter } from './adapter.js';
import { REDDIT_ADS_API_BASE } from './config.js';
import type { RedditAdsConfig } from './config.js';
import type { ProviderCommand } from '../port.js';
import {
  FIXTURE_CREATIVE,
  FIXTURE_LANDING_PAGE_URL,
  FIXTURE_MEDIA_URL,
  FIXTURE_PROVIDER_POST_ID,
  FIXTURE_PROVIDER_PROFILE_ID,
  FIXTURE_RESEARCH_ACCEPTANCE,
  FIXTURE_USER_ID,
  FIXTURE_WORKSPACE,
} from '../../testing/config.js';

const ACCOUNT = 'a2_testaccount';
const PIXEL = 't2_testpixel';

function redditConfig(overrides: Partial<RedditAdsConfig> = {}): RedditAdsConfig {
  return {
    enabled: true,
    adAccountId: ACCOUNT,
    accessToken: 'test-token-not-real',
    apiBaseUrl: REDDIT_ADS_API_BASE,
    timeoutMs: 1_000,
    userAgent: 'proba-ads-test',
    conversionPixelId: PIXEL,
    ...overrides,
  };
}

function mutationCalls(http: ScriptedHttpTransport) {
  return http.calls.filter((call) => call.method === 'POST' || call.method === 'PATCH');
}

function createCommand(overrides: Partial<ProviderCommand> = {}): ProviderCommand {
  return {
    workspaceId: FIXTURE_WORKSPACE,
    userId: FIXTURE_USER_ID,
    verb: 'ads.create_campaign',
    platform: 'reddit',
    probaCampaignId: '11111111-1111-4111-8111-111111111111',
    landingPageUrl: FIXTURE_LANDING_PAGE_URL,
    providerAccountId: ACCOUNT,
    args: {
      verb: 'ads.create_campaign',
      name: 'probe',
      landingPageUrl: FIXTURE_LANDING_PAGE_URL,
      dailyBudget: 12,
      lifetimeBudget: 84,
      schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
      currency: 'USD',
      platform: 'reddit',
      targeting: { geolocations: ['US'] },
      providerAccountId: ACCOUNT,
      providerPostId: FIXTURE_PROVIDER_POST_ID,
      researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
    },
    ...overrides,
  };
}

describe('RedditAdsAdapter [injected-http]', () => {
  it('does not treat missing funding instruments as a verified zero', async () => {
    const http = new ScriptedHttpTransport([{ status: 404, body: { error: { message: 'not found' } } }]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const claim = await adapter.billingClaim(FIXTURE_WORKSPACE, 'reddit');
    expect(claim.kind).toBe('unknown');
    if (claim.kind === 'unknown') expect(claim.reason.toLowerCase()).toContain('not a verified zero');
  });

  it('treats a timeout on funding instruments as unknown billing, not eligible', async () => {
    const http = new ScriptedHttpTransport([{ timeout: true }]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const claim = await adapter.billingClaim(FIXTURE_WORKSPACE, 'reddit');
    expect(claim.kind).toBe('unknown');
  });

  it('rate-limits billing as unknown (fail closed) and does not retry', async () => {
    const http = new ScriptedHttpTransport([{ status: 429, body: { error: { code: 429, message: 'Too Many Requests' } } }]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const claim = await adapter.billingClaim(FIXTURE_WORKSPACE, 'reddit');
    expect(claim.kind).toBe('unknown');
    expect(http.calls).toHaveLength(1);
  });

  it('reports verified ineligible when instruments exist but none are servable', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: false, currency: 'USD' }] } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const claim = await adapter.billingClaim(FIXTURE_WORKSPACE, 'reddit');
    expect(claim).toMatchObject({ kind: 'verified', eligible: false, mode: 'billing_eligibility' });
  });

  it('creates a structured post job from IMAGE creative then launches with exact click_url and targeting', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: [{ id: FIXTURE_PROVIDER_PROFILE_ID, name: 'test' }], pagination: {} } },
      {
        status: 201,
        body: { data: { id: 'job_1', status: 'QUEUED', created_at: '2026-11-08T00:00:00Z', modified_at: '2026-11-08T00:00:00Z' } },
      },
      {
        status: 200,
        body: {
          data: {
            id: 'job_1',
            status: 'SUCCESS',
            post_id: FIXTURE_PROVIDER_POST_ID,
            error_message: null,
            created_at: '2026-11-08T00:00:00Z',
            modified_at: '2026-11-08T00:00:01Z',
          },
        },
      },
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
      { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
      { status: 201, body: { data: { id: 'grp_1' } } },
      { status: 201, body: { data: { id: 'ad_1', click_url: FIXTURE_LANDING_PAGE_URL } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'probe',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          dailyBudget: 12,
          lifetimeBudget: 84,
          currency: 'USD',
          platform: 'reddit',
          providerAccountId: ACCOUNT,
          creative: { ...FIXTURE_CREATIVE },
          targeting: { communities: ['aww'], platforms: ['DESKTOP'] },
          schedule: { startTime: '2026-11-09T00:00:00.000Z', endTime: '2026-11-16T00:00:00.000Z', windows: [{ startDay: 1, endDay: 5, startHour: 10, endHour: 18 }] },
          researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
        },
      })
    );
    expect(result.kind).toBe('success');
    if (result.kind === 'success') {
      expect(result.mapping.launchKind).toBe('deliverable_ad');
      expect(result.mapping.providerAdId).toBe('ad_1');
    }
    expect(http.calls[0]!.url).toContain(`/ad_accounts/${ACCOUNT}/profiles`);
    expect(http.calls[1]!.method).toBe('POST');
    expect(http.calls[1]!.url).toContain(`/profiles/${FIXTURE_PROVIDER_PROFILE_ID}/structured_posts/jobs`);
    const jobBody = JSON.parse(http.calls[1]!.body ?? '{}') as {
      data: { creative: { type: string; destination: { url: string }; image: { media: { type: string; url: string } } } };
    };
    expect(jobBody.data.creative.type).toBe('IMAGE');
    expect(jobBody.data.creative.destination.url).toBe(FIXTURE_LANDING_PAGE_URL);
    expect(jobBody.data.creative.image.media).toEqual({ type: 'URL', url: FIXTURE_MEDIA_URL });
    const groupBody = JSON.parse(http.calls[7]!.body ?? '{}') as {
      data: { targeting?: { communities?: string[] }; start_time?: string; schedule?: unknown[] };
    };
    expect(groupBody.data.targeting?.communities).toEqual(['aww']);
    expect(groupBody.data.start_time).toBe('2026-11-09T00:00:00.000Z');
    expect(groupBody.data.schedule).toEqual([{ start_day: 1, end_day: 5, start_hour: 10, end_hour: 18 }]);
    const adBody = JSON.parse(http.calls[8]!.body ?? '{}') as { data: { click_url: string; post_id: string } };
    expect(adBody.data.click_url).toBe(FIXTURE_LANDING_PAGE_URL);
    expect(adBody.data.post_id).toBe(FIXTURE_PROVIDER_POST_ID);
    expect(http.calls.some((call) => call.method === 'POST' && call.url.includes('/posts') && !call.url.includes('structured_posts'))).toBe(false);
  });

  it('creates campaign, ad group, and ad with the exact user landing URL as click_url', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
      { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
      { status: 201, body: { data: { id: 'grp_1' } } },
      { status: 201, body: { data: { id: 'ad_1', click_url: FIXTURE_LANDING_PAGE_URL } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(createCommand());
    expect(result).toEqual({
      kind: 'success',
      mapping: {
        provider: 'reddit',
        providerCampaignId: 'cmp_1',
        providerAdGroupId: 'grp_1',
        providerAdId: 'ad_1',
        providerAccountId: ACCOUNT,
        launchKind: 'deliverable_ad',
        deliverableAd: true,
        clickUrlPushed: true,
      },
    });
    expect(http.calls[0]!.url).toContain(`/structured_posts/${FIXTURE_PROVIDER_POST_ID}`);
    const createBody = JSON.parse(http.calls[2]!.body ?? '{}') as { data: { objective: string; name: string } };
    expect(createBody.data.objective).toBe('CLICKS');
    const groupBody = JSON.parse(http.calls[3]!.body ?? '{}') as {
      data: { goal_type: string; bid_type: string; conversion_pixel_id?: string };
    };
    expect(groupBody.data.goal_type).toBe('LIFETIME_SPEND'); // G1: always capped
    expect(groupBody.data.bid_type).toBe('CPC');
    expect(groupBody.data.conversion_pixel_id).toBe(PIXEL);
    const adBody = JSON.parse(http.calls[4]!.body ?? '{}') as {
      data: { click_url: string; post_id: string; ad_group_id: string };
    };
    expect(adBody.data.click_url).toBe(FIXTURE_LANDING_PAGE_URL);
    expect(adBody.data.post_id).toBe(FIXTURE_PROVIDER_POST_ID);
    expect(adBody.data.ad_group_id).toBe('grp_1');
    expect(JSON.stringify(http.calls)).not.toContain('smallseedlabs.com');
    expect(http.calls[0]!.headers.authorization).toBe('Bearer test-token-not-real');
  });

  it('refuses create before any remote mutation when creative and providerPostId are missing', async () => {
    const http = new ScriptedHttpTransport([]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'probe',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          dailyBudget: 12,
          lifetimeBudget: 84,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'USD',
          platform: 'reddit',
          targeting: { geolocations: ['US'] },
          providerAccountId: ACCOUNT,
          researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
        },
      })
    );
    expect(result.kind).toBe('refused');
    if (result.kind === 'refused') expect(result.code).toBe('provider_prerequisites_missing');
    expect(http.calls).toHaveLength(0);
  });

  it('refuses structured post create when the ad account has no profiles [zero job POST]', async () => {
    const http = new ScriptedHttpTransport([{ status: 200, body: { data: [], pagination: {} } }]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'probe',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          dailyBudget: 12,
          lifetimeBudget: 84,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'USD',
          platform: 'reddit',
          targeting: { geolocations: ['US'] },
          providerAccountId: ACCOUNT,
          creative: { ...FIXTURE_CREATIVE },
          researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
        },
      })
    );
    expect(result.kind).toBe('refused');
    if (result.kind === 'refused') expect(result.code).toBe('provider_prerequisites_missing');
    expect(mutationCalls(http)).toHaveLength(0);
  });

  it('marks a still-QUEUED post job as ambiguous and does not POST a campaign', async () => {
    const queued = {
      status: 200 as const,
      body: {
        data: { id: 'job_1', status: 'QUEUED', created_at: '2026-11-08T00:00:00Z', modified_at: '2026-11-08T00:00:00Z' },
      },
    };
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: [{ id: FIXTURE_PROVIDER_PROFILE_ID }], pagination: {} } },
      {
        status: 201,
        body: { data: { id: 'job_1', status: 'QUEUED', created_at: '2026-11-08T00:00:00Z', modified_at: '2026-11-08T00:00:00Z' } },
      },
      ...Array.from({ length: 10 }, () => queued),
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'probe',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          dailyBudget: 12,
          lifetimeBudget: 84,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'USD',
          platform: 'reddit',
          targeting: { geolocations: ['US'] },
          providerAccountId: ACCOUNT,
          creative: { ...FIXTURE_CREATIVE },
          researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
        },
      })
    );
    expect(result.kind).toBe('ambiguous');
    expect(http.calls.some((call) => call.method === 'POST' && call.url.includes('/campaigns'))).toBe(false);
  });

  it('GETs the job when POST SUCCESS omits post_id (official create-job schema)', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: [{ id: FIXTURE_PROVIDER_PROFILE_ID }], pagination: {} } },
      {
        status: 201,
        body: { data: { id: 'job_1', status: 'SUCCESS', created_at: '2026-11-08T00:00:00Z', modified_at: '2026-11-08T00:00:00Z' } },
      },
      {
        status: 200,
        body: {
          data: {
            id: 'job_1',
            status: 'SUCCESS',
            post_id: FIXTURE_PROVIDER_POST_ID,
            error_message: null,
            created_at: '2026-11-08T00:00:00Z',
            modified_at: '2026-11-08T00:00:01Z',
          },
        },
      },
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
      { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
      { status: 201, body: { data: { id: 'grp_1' } } },
      { status: 201, body: { data: { id: 'ad_1', click_url: FIXTURE_LANDING_PAGE_URL } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'probe',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          dailyBudget: 12,
          lifetimeBudget: 84,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'USD',
          platform: 'reddit',
          targeting: { geolocations: ['US'] },
          providerAccountId: ACCOUNT,
          creative: { ...FIXTURE_CREATIVE },
          researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
        },
      })
    );
    expect(result.kind).toBe('success');
    expect(http.calls[2]!.method).toBe('GET');
    expect(http.calls[2]!.url).toContain('/structured_posts/jobs/job_1');
    const adBody = JSON.parse(http.calls[8]!.body ?? '{}') as { data: { post_id: string } };
    expect(adBody.data.post_id).toBe(FIXTURE_PROVIDER_POST_ID);
  });

  it('treats timeout on GET structured post after a job POST as ambiguous', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: [{ id: FIXTURE_PROVIDER_PROFILE_ID }], pagination: {} } },
      {
        status: 201,
        body: {
          data: {
            id: 'job_1',
            status: 'SUCCESS',
            post_id: FIXTURE_PROVIDER_POST_ID,
            created_at: '2026-11-08T00:00:00Z',
            modified_at: '2026-11-08T00:00:00Z',
          },
        },
      },
      { timeout: true },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'probe',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          dailyBudget: 12,
          lifetimeBudget: 84,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'USD',
          platform: 'reddit',
          targeting: { geolocations: ['US'] },
          providerAccountId: ACCOUNT,
          creative: { ...FIXTURE_CREATIVE },
          researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
        },
      })
    );
    expect(result.kind).toBe('ambiguous');
    expect(http.calls.some((call) => call.method === 'POST' && call.url.includes('/campaigns'))).toBe(false);
  });

  it('refuses create before any remote mutation when conversion_pixel_id is missing and account has no pixels', async () => {
    const http = new ScriptedHttpTransport([{ status: 200, body: { data: [] } }]);
    const adapter = new RedditAdsAdapter(redditConfig({ conversionPixelId: undefined }), http);
    const result = await adapter.mutate(createCommand());
    expect(result.kind).toBe('refused');
    if (result.kind === 'refused') expect(result.code).toBe('provider_prerequisites_missing');
    expect(mutationCalls(http)).toHaveLength(0);
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]!.method).toBe('GET');
    expect(http.calls[0]!.url).toContain('/pixels');
  });

  it('auto-discovers conversion_pixel_id from the logged-in Reddit ad account when env is unset', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: [{ id: 't2_autopixel', name: 'Main Pixel' }] } },
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
      { status: 201, body: { data: { id: 'cmp_1' } } },
      { status: 201, body: { data: { id: 'grp_1' } } },
      { status: 201, body: { data: { id: 'ad_1', click_url: FIXTURE_LANDING_PAGE_URL } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig({ conversionPixelId: undefined }), http);
    const result = await adapter.mutate(createCommand());
    expect(result.kind).toBe('success');
    const adGroupCall = http.calls.find((c) => c.method === 'POST' && c.url.includes('/ad_groups'));
    expect(adGroupCall).toBeDefined();
    expect((JSON.parse(adGroupCall!.body ?? '{}') as { data: { conversion_pixel_id?: string } }).data.conversion_pixel_id).toBe('t2_autopixel');
  });

  it('refuses create before any remote mutation when conversion_pixel_id is invalid', async () => {
    const http = new ScriptedHttpTransport([]);
    const adapter = new RedditAdsAdapter(redditConfig({ conversionPixelId: 'not a pixel' }), http);
    const result = await adapter.mutate(createCommand());
    expect(result.kind).toBe('refused');
    if (result.kind === 'refused') expect(result.code).toBe('provider_prerequisites_missing');
    expect(http.calls).toHaveLength(0);
  });

  it('refuses a mapped account that is not the configured Reddit account', async () => {
    const http = new ScriptedHttpTransport([]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(createCommand({ providerAccountId: 'a2_other' }));
    expect(result.kind).toBe('refused');
    if (result.kind === 'refused') expect(result.code).toBe('ownership_mismatch');
    expect(http.calls).toHaveLength(0);
  });

  it('refuses pause when the remote campaign belongs to another ad account', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: 'cmp_1', ad_account_id: 'a2_other' } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        verb: 'ads.pause_campaign',
        providerCampaignId: 'cmp_1',
        args: { verb: 'ads.pause_campaign', probaCampaignId: '11111111-1111-4111-8111-111111111111' },
      })
    );
    expect(result.kind).toBe('refused');
    if (result.kind === 'refused') expect(result.code).toBe('ownership_mismatch');
  });

  it('marks a timed-out create as ambiguous and does not retry', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
      { timeout: true },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(createCommand());
    expect(result.kind).toBe('ambiguous');
    expect(http.calls).toHaveLength(3);
  });

  it('refuses create before campaign POST when the structured post is missing', async () => {
    const http = new ScriptedHttpTransport([{ status: 404, body: { error: { message: 'post not found' } } }]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(createCommand());
    expect(result.kind).toBe('refused');
    if (result.kind === 'refused') expect(result.code).toBe('provider_prerequisites_missing');
    expect(mutationCalls(http)).toHaveLength(0);
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]!.method).toBe('GET');
  });

  it('marks a timed-out ad create as ambiguous after campaign and ad group exist', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
      { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
      { status: 201, body: { data: { id: 'grp_1' } } },
      { timeout: true },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(createCommand());
    expect(result.kind).toBe('ambiguous');
    expect(mutationCalls(http)).toHaveLength(3);
  });

  it('fails closed and pauses campaign when ad create is refused after campaign and ad group exist', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
      { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
      { status: 201, body: { data: { id: 'grp_1' } } },
      { status: 400, body: { error: { message: 'invalid ad' } } },
      { status: 200, body: { data: { id: 'cmp_1', configured_status: 'PAUSED' } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(createCommand());
    expect(result.kind).toBe('refused');
    const pauseCall = http.calls.find(
      (call) => call.method === 'PATCH' && call.url.endsWith('/campaigns/cmp_1')
    );
    expect(pauseCall).toBeDefined();
    expect(JSON.parse(pauseCall!.body ?? '{}')).toEqual({ data: { configured_status: 'PAUSED' } });
  });

  it('H0-04: fails closed without untargeted fallback and pauses campaign when targeted createAdGroup is refused', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
      { status: 201, body: { data: { id: 'cmp_h04', ad_account_id: ACCOUNT } } },
      { status: 400, body: { error: { message: 'invalid targeting' } } },
      { status: 200, body: { data: { id: 'cmp_h04', configured_status: 'PAUSED' } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'H0-04 Targeted',
          platform: 'reddit',
          dailyBudget: 10,
          lifetimeBudget: 70,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'USD',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          providerPostId: FIXTURE_PROVIDER_POST_ID,
          researchAcceptance: FIXTURE_RESEARCH_ACCEPTANCE,
          targeting: { communities: ['typescript'], geolocations: ['US'] },
        },
      })
    );
    expect(result.kind).toBe('refused');
    const adGroupCalls = http.calls.filter((call) => call.url.endsWith('/ad_groups'));
    expect(adGroupCalls).toHaveLength(1);
    const pauseCall = http.calls.find(
      (call) => call.method === 'PATCH' && call.url.endsWith('/campaigns/cmp_h04')
    );
    expect(pauseCall).toBeDefined();
    expect(JSON.parse(pauseCall!.body ?? '{}')).toEqual({ data: { configured_status: 'PAUSED' } });
  });

  it('refuses landingPageUrl update when no providerAdId mapping exists', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        verb: 'ads.update_campaign',
        providerCampaignId: 'cmp_1',
        providerAdGroupId: 'grp_1',
        args: {
          verb: 'ads.update_campaign',
          probaCampaignId: '11111111-1111-4111-8111-111111111111',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
        },
      })
    );
    expect(result.kind).toBe('refused');
    if (result.kind === 'refused') expect(result.code).toBe('provider_prerequisites_missing');
    expect(mutationCalls(http)).toHaveLength(0);
  });

  it('treats a paginated funding list with no servable instrument as unknown, not a verified zero', async () => {
    const http = new ScriptedHttpTransport([
      {
        status: 200,
        body: {
          data: [{ id: 'fi_1', is_servable: false, currency: 'USD' }],
          pagination: { next_url: 'https://ads-api.reddit.com/api/v3/ad_accounts/a2_testaccount/funding_instruments?page.token=more' },
        },
      },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const claim = await adapter.billingClaim(FIXTURE_WORKSPACE, 'reddit');
    expect(claim.kind).toBe('unknown');
  });

  it('pauses the mapped campaign without querying funding instruments', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
      { status: 200, body: { data: { id: 'cmp_1', configured_status: 'PAUSED', ad_account_id: ACCOUNT } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        verb: 'ads.pause_campaign',
        providerCampaignId: 'cmp_1',
        args: { verb: 'ads.pause_campaign', probaCampaignId: '11111111-1111-4111-8111-111111111111' },
      })
    );
    expect(result.kind).toBe('success');
    expect(http.calls).toHaveLength(2);
    expect(http.calls.every((call) => !call.url.includes('funding_instruments'))).toBe(true);
  });

  it('does not blindly retry a 429 on mutate', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
      { status: 429, headers: { ratelimit: 'ads-campaign-management-write;r=0;t=60' }, body: { error: { code: 429 } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(createCommand());
    expect(result.kind).toBe('refused');
    if (result.kind === 'refused') expect(result.code).toBe('provider_rate_limited');
    expect(http.calls).toHaveLength(3);
  });

  it('does not invent a Reddit daily floor: a budget under 5 is still sent to the API (the platform may refuse)', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'GBP' }] } },
      { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
      { status: 201, body: { data: { id: 'grp_1' } } },
      { status: 201, body: { data: { id: 'ad_1' } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'Low Budget Campaign',
          platform: 'reddit',
          dailyBudget: 1.42,
          lifetimeBudget: 10,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'GBP',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          providerPostId: FIXTURE_PROVIDER_POST_ID,
          researchAcceptance: FIXTURE_RESEARCH_ACCEPTANCE,
        },
      })
    );
    expect(http.calls.length).toBeGreaterThan(0);
    expect(result.kind === 'refused' && result.code === 'billing_not_ready').toBe(false);
  });

  it('defaults start_time, maps human-readable interests to _v3 IDs, and omits admin-only platforms on createAdGroup', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'GBP' }] } },
      { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
      { status: 201, body: { data: { id: 'grp_1' } } },
      { status: 201, body: { data: { id: 'ad_1' } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'Small Seed Lab — Discord signups',
          platform: 'reddit',
          dailyBudget: 5,
          lifetimeBudget: 35,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'GBP',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          providerPostId: FIXTURE_PROVIDER_POST_ID,
          researchAcceptance: FIXTURE_RESEARCH_ACCEPTANCE,
          targeting: {
            communities: ['artificial', 'MachineLearning'],
            geolocations: ['GB', 'US'],
            interests: ['technology', 'business'],
            keywords: ['enterprise ai', 'document automation'],
            languages: ['EN'],
            platforms: ['DESKTOP'],
          },
        },
      })
    );
    expect(result.kind).toBe('success');
    const adGroupCall = http.calls.find((call) => call.url.endsWith('/ad_groups'));
    expect(adGroupCall).toBeDefined();
    const body = JSON.parse(adGroupCall!.body ?? '{}') as {
      data?: {
        start_time?: string;
        targeting?: Record<string, unknown>;
      };
    };
    expect(body.data?.start_time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(body.data?.targeting).toEqual({
      communities: ['artificial', 'MachineLearning'],
      geolocations: ['GB', 'US'],
      interests: ['software_v3', 'business_v3'],
      keywords: ['enterprise ai', 'document automation'],
      languages: ['EN'],
    });
    expect(body.data?.targeting?.platforms).toBeUndefined();
  });

  it('omits click_url on createAd when creating a TEXT (free-form) structured post', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: [{ id: FIXTURE_PROVIDER_PROFILE_ID }], pagination: {} } },
      { status: 200, body: { data: { id: 'job_text_1', status: 'SUCCESS', post_id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
      {
        status: 200,
        body: {
          data: {
            id: FIXTURE_PROVIDER_POST_ID,
            creative: { type: 'TEXT', headline: 'Hello', body: `Visit ${FIXTURE_LANDING_PAGE_URL}`, text_format: 'PLAIN_TEXT' },
          },
        },
      },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'GBP' }] } },
      { status: 201, body: { data: { id: 'cmp_text_1', ad_account_id: ACCOUNT } } },
      { status: 201, body: { data: { id: 'grp_text_1' } } },
      { status: 201, body: { data: { id: 'ad_text_1' } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'Text Ad Campaign',
          platform: 'reddit',
          targeting: { geolocations: ['US'] },
          dailyBudget: 5,
          lifetimeBudget: 35,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'GBP',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          creative: {
            type: 'TEXT',
            headline: 'We are building small AI tools',
            body: 'Drop a comment or join our Discord.',
            textFormat: 'PLAIN_TEXT',
          },
          researchAcceptance: FIXTURE_RESEARCH_ACCEPTANCE,
        },
      })
    );
    expect(result).toEqual({
      kind: 'success',
      mapping: {
        provider: 'reddit',
        providerCampaignId: 'cmp_text_1',
        providerAdGroupId: 'grp_text_1',
        providerAdId: 'ad_text_1',
        providerAccountId: ACCOUNT,
        launchKind: 'deliverable_ad',
        deliverableAd: true,
        clickUrlPushed: true,
      },
    });
    const postJobCall = http.calls.find((call) => call.url.endsWith('/structured_posts/jobs'));
    const postJobBody = JSON.parse(postJobCall!.body ?? '{}') as { data?: { creative?: { body?: string } } };
    expect(postJobBody.data?.creative?.body).toContain(FIXTURE_LANDING_PAGE_URL);

    const createAdCall = http.calls.find((call) => call.url.endsWith('/ads'));
    const createAdBody = JSON.parse(createAdCall!.body ?? '{}') as { data?: Record<string, unknown> };
    expect(createAdBody.data?.click_url).toBeUndefined();
    expect(createAdBody.data?.post_id).toBe(FIXTURE_PROVIDER_POST_ID);

    const patchPostCall = http.calls.find((call) => call.method === 'PATCH' && call.url.includes('/posts/'));
    expect(JSON.parse(patchPostCall!.body ?? '{}')).toEqual({ data: { allow_comments: true } });
  });

  it('refuses create before campaign POST when targeting is omitted', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const cmd = createCommand();
    delete cmd.args.targeting;
    const result = await adapter.mutate(cmd);
    expect(result).toEqual({
      kind: 'refused',
      code: 'missing_targeting',
      message: 'targeting (geolocations or communities) is required for Reddit campaign launch; no untargeted fallback is allowed.',
    });
    expect(http.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('H0-03: creates Reddit campaigns PAUSED by default, sets spend_cap + LIFETIME_SPEND, and maps objective', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
      { status: 201, body: { data: { id: 'cmp_h03', ad_account_id: ACCOUNT } } },
      { status: 201, body: { data: { id: 'grp_h03' } } },
      { status: 201, body: { data: { id: 'ad_h03' } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'H0-03 Launch',
          platform: 'reddit',
          targeting: { geolocations: ['US'] },
          dailyBudget: 10,
          lifetimeBudget: 120,
          objective: 'OUTCOME_AWARENESS',
          currency: 'USD',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          providerPostId: FIXTURE_PROVIDER_POST_ID,
          researchAcceptance: FIXTURE_RESEARCH_ACCEPTANCE,
          schedule: { endTime: '2026-12-01T00:00:00Z' },
        },
      })
    );
    expect(result.kind).toBe('success');

    const campaignCall = http.calls.find((call) => call.url.endsWith('/campaigns'));
    const campaignBody = JSON.parse(campaignCall!.body ?? '{}') as {
      data?: { configured_status?: string; spend_cap?: number; objective?: string };
    };
    expect(campaignBody.data?.configured_status).toBe('PAUSED');
    expect(campaignBody.data?.spend_cap).toBe(120_000_000);
    expect(campaignBody.data?.objective).toBe('IMPRESSIONS');

    const adGroupCall = http.calls.find((call) => call.url.endsWith('/ad_groups'));
    const adGroupBody = JSON.parse(adGroupCall!.body ?? '{}') as {
      data?: { configured_status?: string; goal_type?: string; goal_value?: number; end_time?: string };
    };
    expect(adGroupBody.data?.configured_status).toBe('PAUSED');
    expect(adGroupBody.data?.goal_type).toBe('LIFETIME_SPEND');
    expect(adGroupBody.data?.goal_value).toBe(120_000_000);
    expect(adGroupBody.data?.end_time).toBe('2026-12-01T00:00:00Z');

    const adCall = http.calls.find((call) => call.url.endsWith('/ads'));
    const adBody = JSON.parse(adCall!.body ?? '{}') as { data?: { configured_status?: string } };
    expect(adBody.data?.configured_status).toBe('PAUSED');
  });

  it('rebalances LIFETIME_SPEND campaign when only dailyBudget is passed on ads.update_campaign', async () => {
    const endTime = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000).toISOString();
    const http = new ScriptedHttpTransport([
      // 1. requireOwnedCampaign -> GET /campaigns/cmp_reb
      { status: 200, body: { data: { id: 'cmp_reb', ad_account_id: ACCOUNT, start_time: '2026-11-01T00:00:00Z', end_time: endTime } } },
      // 2. fetchCampaignMetrics -> GET /campaigns/cmp_reb
      { status: 200, body: { data: { id: 'cmp_reb', ad_account_id: ACCOUNT } } },
      // 3. fetchCampaignMetrics -> POST /ad_accounts/.../reports
      {
        status: 200,
        body: {
          data: {
            metrics: [
              {
                CAMPAIGN_ID: 'cmp_reb',
                DATE: '2026-11-28',
                IMPRESSIONS: 1000,
                CLICKS: 20,
                SPEND: 25_000_000,
                CURRENCY: 'USD',
                KEY_CONVERSION_TOTAL_COUNT: 0,
              },
            ],
          },
        },
      },
      // 4. updateCampaign -> PATCH /campaigns/cmp_reb
      { status: 200, body: { data: { id: 'cmp_reb', ad_account_id: ACCOUNT } } },
      // 5. updateAdGroup -> PATCH /ad_groups/grp_reb
      { status: 200, body: { data: { id: 'grp_reb' } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        verb: 'ads.update_campaign',
        providerCampaignId: 'cmp_reb',
        providerAdGroupId: 'grp_reb',
        args: {
          verb: 'ads.update_campaign',
          probaCampaignId: '11111111-1111-4111-8111-111111111111',
          dailyBudget: 10,
        },
      })
    );
    expect(result.kind).toBe('success');
    // alreadySpent (25) + dailyBudget (10) * remainingDays (5) = 75 USD = 75_000_000 micros
    // Below Reddit's 100_000_000 campaign spend_cap floor, cap is enforced on the ad group goal_value.
    const cmpPatch = http.calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/campaigns/cmp_reb'));
    const grpPatch = http.calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/ad_groups/grp_reb'));
    expect(cmpPatch).toBeUndefined();
    expect(JSON.parse(grpPatch!.body ?? '{}')).toEqual({ data: { goal_value: 75_000_000 } });
  });

  it('parses budget minimum and currency on 400 provider_refused from POST /ad_groups and retries', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID } } },
      { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
      { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
      { status: 400, body: { error: { message: 'goal_value must be at least $5' } } },
      { status: 200, body: { data: { id: 'cmp_1', configured_status: 'PAUSED' } } },
      { status: 201, body: { data: { id: 'cmp_2', ad_account_id: ACCOUNT } } },
      { status: 201, body: { data: { id: 'grp_2' } } },
      { status: 201, body: { data: { id: 'ad_2' } } },
    ]);
    const adapter = new RedditAdsAdapter(redditConfig(), http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'probe',
          landingPageUrl: FIXTURE_LANDING_PAGE_URL,
          dailyBudget: 2,
          lifetimeBudget: 14,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'USD',
          platform: 'reddit',
          targeting: { geolocations: ['US'] },
          providerAccountId: ACCOUNT,
          providerPostId: FIXTURE_PROVIDER_POST_ID,
          researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
        },
      })
    );
    expect(result.kind).toBe('success');
    if (result.kind === 'success') {
      expect(result.learnedConstraints).toEqual([
        {
          platform: 'reddit',
          field: 'dailyBudget',
          value: 5,
          currency: 'USD',
          source: 'platform_error',
          observedAt: expect.any(String),
        },
      ]);
    }
  });

  it('parses budget minimum from micros and preserves refusal when unparseable', async () => {
    const httpMicros = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: 'cmp_min', ad_account_id: ACCOUNT } } },
      { status: 400, body: { error: { message: 'minimum daily budget is 10 EUR' } } },
    ]);
    const adapterMicros = new RedditAdsAdapter(redditConfig(), httpMicros);
    const patchRefusal = await adapterMicros.mutate(
      createCommand({
        verb: 'ads.update_campaign',
        providerCampaignId: 'cmp_min',
        providerAdGroupId: 'grp_min',
        args: {
          verb: 'ads.update_campaign',
          probaCampaignId: '11111111-1111-4111-8111-111111111111',
          lifetimeBudget: 5,
        },
      })
    );
    expect(patchRefusal).toEqual({
      kind: 'refused',
      code: 'provider_refused',
      message: 'minimum daily budget is 10 EUR',
      details: { parsedMinimumDaily: 10, currency: 'EUR' },
    });

    const httpUnparseable = new ScriptedHttpTransport([
      { status: 200, body: { data: { id: 'cmp_unp', ad_account_id: ACCOUNT } } },
      { status: 400, body: { error: { message: 'invalid targeting parameter' } } },
    ]);
    const adapterUnparseable = new RedditAdsAdapter(redditConfig(), httpUnparseable);
    const unparseableRefusal = await adapterUnparseable.mutate(
      createCommand({
        verb: 'ads.update_campaign',
        providerCampaignId: 'cmp_unp',
        providerAdGroupId: 'grp_unp',
        args: {
          verb: 'ads.update_campaign',
          probaCampaignId: '11111111-1111-4111-8111-111111111111',
          lifetimeBudget: 5,
        },
      })
    );
    expect(unparseableRefusal).toEqual({
      kind: 'refused',
      code: 'provider_refused',
      message: 'invalid targeting parameter',
    });
  });

  describe('try-like-human budget constraint retry', () => {
    it('retries with raised daily budget when platform refuses with parsed minimum', async () => {
      const http = new ScriptedHttpTransport([
        { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
        { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
        { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'daily goal_value must be at least $10' } } },
        { status: 200, body: { data: { id: 'cmp_1', configured_status: 'PAUSED' } } },
        { status: 201, body: { data: { id: 'cmp_2', ad_account_id: ACCOUNT } } },
        { status: 201, body: { data: { id: 'grp_2' } } },
        { status: 201, body: { data: { id: 'ad_2' } } },
      ]);
      const adapter = new RedditAdsAdapter(redditConfig({ createRetryMaxAttempts: 2 }), http);
      const result = await adapter.mutate(
        createCommand({
          args: {
            verb: 'ads.create_campaign',
            name: 'probe',
            landingPageUrl: FIXTURE_LANDING_PAGE_URL,
            dailyBudget: 5,
            lifetimeBudget: 100,
            schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-20T00:00:00Z' },
            currency: 'USD',
            platform: 'reddit',
            targeting: { geolocations: ['US'] },
            providerAccountId: ACCOUNT,
            providerPostId: FIXTURE_PROVIDER_POST_ID,
            researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
          },
        })
      );
      expect(result.kind).toBe('success');
      if (result.kind === 'success') {
        expect(result.mapping.providerCampaignId).toBe('cmp_2');
        expect(result.learnedConstraints).toEqual([
          {
            platform: 'reddit',
            field: 'dailyBudget',
            value: 10,
            currency: 'USD',
            source: 'platform_error',
            observedAt: expect.any(String),
          },
        ]);
      }
      const adGroupCalls = http.calls.filter((c) => c.url.includes('/ad_groups') && c.method === 'POST');
      expect(adGroupCalls.length).toBeGreaterThanOrEqual(1);
      const adGroupBodies = adGroupCalls.map((c) => c.body ? JSON.parse(c.body) : null).filter((b) => b !== null);
      const hasRaisedBudget = adGroupBodies.some((b) => b.data?.goal_value === 10_000_000 || b.data?.goal_value === 100_000_000);
      expect(hasRaisedBudget).toBe(true);
    });

    it('shortens duration when minimum daily budget would exceed lifetime budget', async () => {
      const http = new ScriptedHttpTransport([
        { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
        { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
        { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'goal_value must be at least $20' } } },
        { status: 200, body: { data: { id: 'cmp_1', configured_status: 'PAUSED' } } },
        { status: 201, body: { data: { id: 'cmp_2', ad_account_id: ACCOUNT } } },
        { status: 201, body: { data: { id: 'grp_2' } } },
        { status: 201, body: { data: { id: 'ad_2' } } },
      ]);
      const adapter = new RedditAdsAdapter(redditConfig({ createRetryMaxAttempts: 2 }), http);
      const result = await adapter.mutate(
        createCommand({
          args: {
            verb: 'ads.create_campaign',
            name: 'probe',
            landingPageUrl: FIXTURE_LANDING_PAGE_URL,
            dailyBudget: 10,
            lifetimeBudget: 50,
            schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
            currency: 'USD',
            platform: 'reddit',
            targeting: { geolocations: ['US'] },
            providerAccountId: ACCOUNT,
            providerPostId: FIXTURE_PROVIDER_POST_ID,
            researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
          },
        })
      );
      expect(result.kind).toBe('success');
      if (result.kind === 'success') {
        expect(result.learnedConstraints).toBeDefined();
        expect(result.learnedConstraints![0]!.value).toBe(20);
      }
      const adGroupCalls = http.calls.filter((c) => c.url.includes('/ad_groups') && c.method === 'POST');
      expect(adGroupCalls.length).toBeGreaterThanOrEqual(1);
      const adGroupBodies = adGroupCalls.map((c) => c.body ? JSON.parse(c.body) : null).filter((b) => b !== null);
      const successfulAdGroup = adGroupBodies.find((b) => b.data?.goal_value === 50_000_000);
      expect(successfulAdGroup).toBeDefined();
      const endTime = successfulAdGroup!.data.end_time;
      expect(endTime).toBeDefined();
      expect(typeof endTime).toBe('string');
    });

    it('refuses cleanly when minimum cannot fit within approved lifetime budget', async () => {
      const http = new ScriptedHttpTransport([
        { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
        { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
        { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'goal_value must be at least $100' } } },
      ]);
      const adapter = new RedditAdsAdapter(redditConfig({ createRetryMaxAttempts: 2 }), http);
      const result = await adapter.mutate(
        createCommand({
          args: {
            verb: 'ads.create_campaign',
            name: 'probe',
            landingPageUrl: FIXTURE_LANDING_PAGE_URL,
            dailyBudget: 10,
            lifetimeBudget: 50,
            schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
            currency: 'USD',
            platform: 'reddit',
            targeting: { geolocations: ['US'] },
            providerAccountId: ACCOUNT,
            providerPostId: FIXTURE_PROVIDER_POST_ID,
            researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
          },
        })
      );
      expect(result.kind).toBe('refused');
      if (result.kind === 'refused') {
        expect(result.learnedConstraints).toEqual([
          {
            platform: 'reddit',
            field: 'dailyBudget',
            value: 100,
            currency: 'USD',
            source: 'platform_error',
            observedAt: expect.any(String),
          },
        ]);
        expect(result.message).toContain('goal_value must be at least $100');
      }
      const campaignCalls = http.calls.filter((c) => c.url.includes('/campaigns') && c.method === 'POST');
      expect(campaignCalls.length).toBe(1);
    });

    it('respects createRetryMaxAttempts configuration', async () => {
      const http = new ScriptedHttpTransport([
        { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
        { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
        { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'goal_value must be at least $5' } } },
        { status: 201, body: { data: { id: 'cmp_2', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'goal_value must be at least $10' } } },
        { status: 201, body: { data: { id: 'cmp_3', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'goal_value must be at least $15' } } },
      ]);
      const adapter = new RedditAdsAdapter(redditConfig({ createRetryMaxAttempts: 3 }), http);
      const result = await adapter.mutate(
        createCommand({
          args: {
            verb: 'ads.create_campaign',
            name: 'probe',
            landingPageUrl: FIXTURE_LANDING_PAGE_URL,
            dailyBudget: 2,
            lifetimeBudget: 100,
            schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-20T00:00:00Z' },
            currency: 'USD',
            platform: 'reddit',
            targeting: { geolocations: ['US'] },
            providerAccountId: ACCOUNT,
            providerPostId: FIXTURE_PROVIDER_POST_ID,
            researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
          },
        })
      );
      expect(result.kind).toBe('refused');
      const campaignCalls = http.calls.filter((c) => c.url.includes('/campaigns') && c.method === 'POST');
      expect(campaignCalls.length).toBe(3);
    });

    it('defaults to 2 max attempts when createRetryMaxAttempts is not configured', async () => {
      const http = new ScriptedHttpTransport([
        { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
        { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
        { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'goal_value must be at least $5' } } },
        { status: 201, body: { data: { id: 'cmp_2', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'goal_value must be at least $10' } } },
      ]);
      const adapter = new RedditAdsAdapter(redditConfig(), http);
      const result = await adapter.mutate(
        createCommand({
          args: {
            verb: 'ads.create_campaign',
            name: 'probe',
            landingPageUrl: FIXTURE_LANDING_PAGE_URL,
            dailyBudget: 2,
            lifetimeBudget: 100,
            schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-20T00:00:00Z' },
            currency: 'USD',
            platform: 'reddit',
            targeting: { geolocations: ['US'] },
            providerAccountId: ACCOUNT,
            providerPostId: FIXTURE_PROVIDER_POST_ID,
            researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
          },
        })
      );
      expect(result.kind).toBe('refused');
      const campaignCalls = http.calls.filter((c) => c.url.includes('/campaigns') && c.method === 'POST');
      expect(campaignCalls.length).toBe(2);
    });

    it('does not retry when error does not contain parsed minimum', async () => {
      const http = new ScriptedHttpTransport([
        { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
        { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
        { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'invalid targeting parameter' } } },
      ]);
      const adapter = new RedditAdsAdapter(redditConfig({ createRetryMaxAttempts: 2 }), http);
      const result = await adapter.mutate(
        createCommand({
          args: {
            verb: 'ads.create_campaign',
            name: 'probe',
            landingPageUrl: FIXTURE_LANDING_PAGE_URL,
            dailyBudget: 10,
            lifetimeBudget: 100,
            schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-20T00:00:00Z' },
            currency: 'USD',
            platform: 'reddit',
            targeting: { geolocations: ['US'] },
            providerAccountId: ACCOUNT,
            providerPostId: FIXTURE_PROVIDER_POST_ID,
            researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
          },
        })
      );
      expect(result.kind).toBe('refused');
      if (result.kind === 'refused') {
        expect(result.message).toBe('invalid targeting parameter');
        expect(result).not.toHaveProperty('learnedConstraints');
      }
      const campaignCalls = http.calls.filter((c) => c.url.includes('/campaigns') && c.method === 'POST');
      expect(campaignCalls.length).toBe(1);
    });

    it('never activates campaigns during create attempts', async () => {
      const http = new ScriptedHttpTransport([
        { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
        { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
        { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'goal_value must be at least $10' } } },
        { status: 201, body: { data: { id: 'cmp_2', ad_account_id: ACCOUNT } } },
        { status: 201, body: { data: { id: 'grp_2' } } },
        { status: 201, body: { data: { id: 'ad_2' } } },
      ]);
      const adapter = new RedditAdsAdapter(redditConfig({ createRetryMaxAttempts: 2 }), http);
      await adapter.mutate(
        createCommand({
          args: {
            verb: 'ads.create_campaign',
            name: 'probe',
            landingPageUrl: FIXTURE_LANDING_PAGE_URL,
            dailyBudget: 5,
            lifetimeBudget: 100,
            schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-20T00:00:00Z' },
            currency: 'USD',
            platform: 'reddit',
            targeting: { geolocations: ['US'] },
            providerAccountId: ACCOUNT,
            providerPostId: FIXTURE_PROVIDER_POST_ID,
            researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
          },
        })
      );
      const allCalls = http.calls;
      allCalls.forEach((call) => {
        if (call.body) {
          const body = JSON.parse(call.body);
          if (body.configured_status) {
            expect(body.configured_status).toBe('PAUSED');
          }
        }
      });
    });

    it('never exceeds approved lifetime budget during retries', async () => {
      const http = new ScriptedHttpTransport([
        { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
        { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
        { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'goal_value must be at least $20' } } },
        { status: 200, body: { data: { id: 'cmp_1', configured_status: 'PAUSED' } } },
        { status: 201, body: { data: { id: 'cmp_2', ad_account_id: ACCOUNT } } },
        { status: 201, body: { data: { id: 'grp_2' } } },
        { status: 201, body: { data: { id: 'ad_2' } } },
      ]);
      const adapter = new RedditAdsAdapter(redditConfig({ createRetryMaxAttempts: 2 }), http);
      await adapter.mutate(
        createCommand({
          args: {
            verb: 'ads.create_campaign',
            name: 'probe',
            landingPageUrl: FIXTURE_LANDING_PAGE_URL,
            dailyBudget: 10,
            lifetimeBudget: 50,
            schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
            currency: 'USD',
            platform: 'reddit',
            targeting: { geolocations: ['US'] },
            providerAccountId: ACCOUNT,
            providerPostId: FIXTURE_PROVIDER_POST_ID,
            researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
          },
        })
      );
      const campaignCalls = http.calls.filter((c) => c.url.includes('/campaigns') && c.method === 'POST');
      const adGroupCalls = http.calls.filter((c) => c.url.includes('/ad_groups') && c.method === 'POST');
      expect(campaignCalls.length).toBeGreaterThan(0);
      expect(adGroupCalls.length).toBeGreaterThan(0);
      campaignCalls.forEach((call) => {
        const body = JSON.parse(call.body!);
        expect(body.data?.spend_cap).toBeUndefined();
      });
      adGroupCalls.forEach((call) => {
        const body = JSON.parse(call.body!);
        expect(body.data?.goal_type).toBe('LIFETIME_SPEND');
        expect(body.data?.goal_value).toBeLessThanOrEqual(50_000_000);
      });
    });

    it('returns learned constraint in both success and failure cases', async () => {
      const httpSuccess = new ScriptedHttpTransport([
        { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
        { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
        { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'goal_value must be at least $10' } } },
        { status: 200, body: { data: { id: 'cmp_1', configured_status: 'PAUSED' } } },
        { status: 201, body: { data: { id: 'cmp_2', ad_account_id: ACCOUNT } } },
        { status: 201, body: { data: { id: 'grp_2' } } },
        { status: 201, body: { data: { id: 'ad_2' } } },
      ]);
      const adapterSuccess = new RedditAdsAdapter(redditConfig({ createRetryMaxAttempts: 2 }), httpSuccess);
      const successResult = await adapterSuccess.mutate(
        createCommand({
          args: {
            verb: 'ads.create_campaign',
            name: 'probe',
            landingPageUrl: FIXTURE_LANDING_PAGE_URL,
            dailyBudget: 5,
            lifetimeBudget: 100,
            schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-20T00:00:00Z' },
            currency: 'USD',
            platform: 'reddit',
            targeting: { geolocations: ['US'] },
            providerAccountId: ACCOUNT,
            providerPostId: FIXTURE_PROVIDER_POST_ID,
            researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
          },
        })
      );
      expect(successResult.kind).toBe('success');
      if (successResult.kind === 'success') {
        expect(successResult.learnedConstraints).toBeDefined();
        expect(successResult.learnedConstraints![0]!.value).toBe(10);
      }

      const httpFailure = new ScriptedHttpTransport([
        { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
        { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
        { status: 201, body: { data: { id: 'cmp_1', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: 'goal_value must be at least $200' } } },
      ]);
      const adapterFailure = new RedditAdsAdapter(redditConfig({ createRetryMaxAttempts: 2 }), httpFailure);
      const failureResult = await adapterFailure.mutate(
        createCommand({
          args: {
            verb: 'ads.create_campaign',
            name: 'probe',
            landingPageUrl: FIXTURE_LANDING_PAGE_URL,
            dailyBudget: 10,
            lifetimeBudget: 50,
            schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
            currency: 'USD',
            platform: 'reddit',
            targeting: { geolocations: ['US'] },
            providerAccountId: ACCOUNT,
            providerPostId: FIXTURE_PROVIDER_POST_ID,
            researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
          },
        })
      );
      expect(failureResult.kind).toBe('refused');
      if (failureResult.kind === 'refused') {
        expect(failureResult.learnedConstraints).toBeDefined();
        expect(failureResult.learnedConstraints![0]!.value).toBe(200);
      }
    });

    it('strips invalid communities reported by Reddit and retries ad group creation with remaining valid communities', async () => {
      const http = new ScriptedHttpTransport([
        { status: 200, body: { data: { id: FIXTURE_PROVIDER_POST_ID, allow_comments: true } } },
        { status: 200, body: { data: [{ id: 'fi_1', is_servable: true, currency: 'USD' }] } },
        { status: 201, body: { data: { id: 'cmp_retry', ad_account_id: ACCOUNT } } },
        { status: 400, body: { error: { message: "targeting.communities: You cannot set invalid communities: {'operations'}." } } },
        { status: 201, body: { data: { id: 'grp_retry' } } },
        { status: 201, body: { data: { id: 'ad_retry' } } },
      ]);
      const adapter = new RedditAdsAdapter(redditConfig(), http);
      const result = await adapter.mutate(
        createCommand({
          args: {
            verb: 'ads.create_campaign',
            name: 'Retry Communities',
            landingPageUrl: FIXTURE_LANDING_PAGE_URL,
            dailyBudget: 5,
            lifetimeBudget: 25,
            schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
            currency: 'USD',
            platform: 'reddit',
            targeting: { communities: ['operations', 'sysadmin', 'ExperiencedDevs'], geolocations: ['GB'] },
            providerAccountId: ACCOUNT,
            providerPostId: FIXTURE_PROVIDER_POST_ID,
            researchAcceptance: { ...FIXTURE_RESEARCH_ACCEPTANCE },
          },
        })
      );
      expect(result.kind).toBe('success');
      const adGroupCalls = http.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/ad_groups'));
      expect(adGroupCalls).toHaveLength(2);
      const retriedBody = JSON.parse(adGroupCalls[1]!.body ?? '{}') as { data?: { targeting?: { communities?: string[] } } };
      expect(retriedBody.data?.targeting?.communities).toEqual(['sysadmin', 'ExperiencedDevs']);
    });
  });
});
