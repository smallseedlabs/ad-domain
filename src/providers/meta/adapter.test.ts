import { describe, expect, it } from 'vitest';
import { ScriptedHttpTransport } from '../scripted-http.js';
import type { ProviderCommand } from '../port.js';
import { MetaAdsAdapter } from './adapter.js';

function createCommand(overrides: Partial<ProviderCommand> = {}): ProviderCommand {
  return {
    workspaceId: 'ws_1',
    userId: 'u_1',
    verb: 'ads.create_campaign',
    platform: 'meta',
    probaCampaignId: 'pc_meta_1',
    args: {
      verb: 'ads.create_campaign',
      name: 'Proba Meta Launch',
      landingPageUrl: 'https://smallseedlabs.co.uk/',
      dailyBudget: 15,
      lifetimeBudget: 105,
      schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
      currency: 'USD',
      platform: 'meta',
      targeting: { geolocations: ['US'] },
      creative: {
        type: 'IMAGE',
        headline: 'Automate your growth',
        body: 'AI-native ad operations.',
        mediaUrl: 'https://smallseedlabs.co.uk/hero.png',
      },
    },
    ...overrides,
  };
}

describe('MetaAdsAdapter', () => {
  it('uploads image creative and launches campaign -> adset -> adcreative -> ad', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1, currency: 'USD' } },
      { status: 200, body: { data: [{ id: 'page_1', name: 'SmallSeed' }] } },
      { status: 200, body: { images: { 'hero.png': { hash: 'hash_img_1' } } } },
      { status: 200, body: { id: 'meta_cmp_1' } },
      { status: 200, body: { id: 'meta_set_1' } },
      { status: 200, body: { id: 'meta_cr_1' } },
      { status: 200, body: { id: 'meta_ad_1' } },
    ]);
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http);
    const result = await adapter.mutate(createCommand());
    expect(result).toEqual({
      kind: 'success',
      mapping: {
        provider: 'meta',
        providerCampaignId: 'meta_cmp_1',
        providerAdGroupId: 'meta_set_1',
        providerAdId: 'meta_ad_1',
        providerAccountId: 'act_123',
        launchKind: 'deliverable_ad',
        deliverableAd: true,
        clickUrlPushed: true,
        providerStatus: 'PAUSED',
      },
    });
    expect(http.calls[2]!.url).toContain('/act_123/adimages');
    expect(JSON.parse(http.calls[3]!.body ?? '{}').is_adset_budget_sharing_enabled).toBe(false);
    expect(JSON.parse(http.calls[4]!.body ?? '{}').bid_strategy).toBe('LOWEST_COST_WITHOUT_CAP');
    expect(JSON.parse(http.calls[4]!.body ?? '{}').dsa_beneficiary).toBe('SmallSeed');
    expect(JSON.parse(http.calls[4]!.body ?? '{}').dsa_payor).toBe('SmallSeed');
    expect(JSON.parse(http.calls[5]!.body ?? '{}').object_story_spec.link_data.image_hash).toBe('hash_img_1');
  });

  it('uploads mp4 video creative to advideos and creates video_data adcreative', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1, currency: 'USD' } },
      { status: 200, body: { data: [{ id: 'page_1' }] } },
      { status: 200, body: { id: 'vid_99' } },
      { status: 200, body: { id: 'meta_cmp_2' } },
      { status: 200, body: { id: 'meta_set_2' } },
      { status: 200, body: { id: 'meta_cr_2' } },
      { status: 200, body: { id: 'meta_ad_2' } },
    ]);
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: '123' }, http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'Video Launch',
          landingPageUrl: 'https://smallseedlabs.co.uk/',
          dailyBudget: 20,
          lifetimeBudget: 140,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'USD',
          platform: 'meta',
          targeting: { geolocations: ['US'] },
          creative: {
            type: 'IMAGE',
            headline: 'Watch Proba',
            body: 'Demo video',
            mediaUrl: 'https://smallseedlabs.co.uk/demo.mp4',
          },
        },
      })
    );
    expect(result.kind).toBe('success');
    expect(http.calls[2]!.url).toContain('/act_123/advideos');
    expect(JSON.parse(http.calls[5]!.body ?? '{}').object_story_spec.video_data.video_id).toBe('vid_99');
  });

  it('pauses Meta campaign and fetches Insights metrics', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { success: true } },
      { status: 200, body: { data: [{ date_start: '2026-11-14', impressions: '1200', clicks: '30', spend: '6.50', actions: [{ value: '4' }] }] } },
      { status: 200, body: { id: 'act_123', currency: 'USD' } },
    ]);
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http);
    const pauseRes = await adapter.mutate({
      workspaceId: 'ws_1',
      userId: 'u_1',
      verb: 'ads.pause_campaign',
      platform: 'meta',
      probaCampaignId: 'pc_1',
      providerCampaignId: 'meta_cmp_1',
      args: { verb: 'ads.pause_campaign', probaCampaignId: 'pc_1' },
    });
    expect(pauseRes.kind).toBe('success');

    const metricsRes = await adapter.fetchCampaignMetrics({
      workspaceId: 'ws_1',
      userId: 'u_1',
      probaCampaignId: 'pc_1',
      providerAccountId: 'act_123',
      providerCampaignId: 'meta_cmp_1',
      periodStart: '2026-11-01T00:00:00.000Z',
      periodEnd: '2026-11-14T23:59:59.000Z',
      granularity: 'day',
      timezone: 'UTC',
      fetchedAt: '2026-11-14T12:00:00.000Z',
      reportMaxPages: 1,
    });
    expect(metricsRes).toEqual({
      kind: 'ok',
      observations: [
        {
          version: 1,
          platform: 'meta',
          accountId: 'act_123',
          campaignId: 'meta_cmp_1',
          granularity: 'day',
          periodStart: '2026-11-14T00:00:00.000Z',
          periodEnd: '2026-11-14T23:59:59.000Z',
          metrics: { impressions: 1200, clicks: 30, spend: 6.5, conversions: 4 },
          currency: 'USD',
          fetchedAt: '2026-11-14T12:00:00.000Z',
          timezone: 'UTC',
          revision: 0,
        },
      ],
      quarantined: [],
      pages: 1,
    });
  });

  it('cleans up partial campaign when ad create is refused', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1, currency: 'GBP' } },
      { status: 200, body: { data: [{ id: 'page_1', name: 'SmallSeed' }] } },
      { status: 200, body: { id: 'meta_cmp_orphan' } },
      { status: 200, body: { id: 'meta_set_1' } },
      { status: 200, body: { id: 'meta_cr_1' } },
      { status: 400, body: { error: { message: 'Ad refused' } } },
      { status: 200, body: { success: true } },
    ]);
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http);
    const result = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'Orphan Check',
          landingPageUrl: 'https://smallseedlabs.co.uk/',
          dailyBudget: 10,
          lifetimeBudget: 70,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'GBP',
          platform: 'meta',
          targeting: { geolocations: ['GB'] },
          creative: { type: 'TEXT', headline: 'Hi', body: 'Body', textFormat: 'PLAIN_TEXT' },
        },
      })
    );
    expect(result).toMatchObject({ kind: 'refused', code: 'provider_refused' });
    expect(http.calls[6]!.url).toContain('/meta_cmp_orphan');
    expect(JSON.parse(http.calls[6]!.body ?? '{}')).toEqual({ status: 'DELETED' });
  });

  it('H0-05: launches Meta campaign/adset/ad PAUSED, supports lifetime_budget + end_time, and rejects missing geo or budget', async () => {
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1, currency: 'USD' } },
      { status: 200, body: { data: [{ id: 'page_1', name: 'SmallSeed' }] } },
    ]));
    const missingGeo = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'No Geo',
          landingPageUrl: 'https://smallseedlabs.co.uk/',
          dailyBudget: 15,
          lifetimeBudget: 105,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'USD',
          platform: 'meta',
          creative: { type: 'TEXT', headline: 'Hi', body: 'Body', textFormat: 'PLAIN_TEXT' },
        },
      })
    );
    expect(missingGeo).toMatchObject({ kind: 'refused', code: 'missing_targeting' });

    const adapterNoBudget = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1, currency: 'USD' } },
      { status: 200, body: { data: [{ id: 'page_1', name: 'SmallSeed' }] } },
    ]));
    const missingBudget = await adapterNoBudget.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'No Budget',
          landingPageUrl: 'https://smallseedlabs.co.uk/',
          dailyBudget: 0,
          currency: 'USD',
          platform: 'meta',
          targeting: { geolocations: ['US'] },
          creative: { type: 'TEXT', headline: 'Hi', body: 'Body', textFormat: 'PLAIN_TEXT' },
        },
      })
    );
    expect(missingBudget).toMatchObject({ kind: 'refused', code: 'missing_budget' });

    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1, currency: 'USD' } },
      { status: 200, body: { data: [{ id: 'page_1', name: 'SmallSeed' }] } },
      { status: 200, body: { id: 'meta_cmp_paused' } },
      { status: 200, body: { id: 'meta_set_paused' } },
      { status: 200, body: { id: 'meta_cr_paused' } },
      { status: 200, body: { id: 'meta_ad_paused' } },
    ]);
    const adapterPaused = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http);
    const ok = await adapterPaused.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'Lifetime Paused',
          landingPageUrl: 'https://smallseedlabs.co.uk/',
          dailyBudget: 15,
          lifetimeBudget: 150,
          currency: 'USD',
          platform: 'meta',
          targeting: { geolocations: ['GB'] },
          schedule: { endTime: '2026-12-01T00:00:00Z' },
          creative: { type: 'TEXT', headline: 'Hi', body: 'Body', textFormat: 'PLAIN_TEXT' },
        } as never,
      })
    );
    expect(ok.kind).toBe('success');
    expect(JSON.parse(http.calls[2]!.body ?? '{}').status).toBe('PAUSED');
    const adSetBody = JSON.parse(http.calls[3]!.body ?? '{}');
    expect(adSetBody.status).toBe('PAUSED');
    expect(adSetBody.lifetime_budget).toBe(15000);
    expect(adSetBody.end_time).toBe('2026-12-01T00:00:00Z');
    expect(adSetBody.targeting).toEqual({ geo_locations: { countries: ['GB'] }, targeting_automation: { advantage_audience: 0 } });
    expect(JSON.parse(http.calls[5]!.body ?? '{}').status).toBe('PAUSED');
  });

  it('falls back to link_data.picture when /adimages lacks capability (#3) and resolves interest targeting + full resume', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1, currency: 'GBP' } },
      { status: 200, body: { data: [{ id: 'page_1', name: 'SmallSeed' }] } },
      { status: 200, body: { data: [{ id: '6003139266461', name: 'SaaS' }] } },
      { status: 400, body: { error: { code: 3, message: '(#3) Application does not have the capability to make this API call.' } } },
      { status: 200, body: { id: 'meta_cmp_dev' } },
      { status: 200, body: { id: 'meta_set_dev' } },
      { status: 200, body: { id: 'meta_cr_dev' } },
      { status: 200, body: { id: 'meta_ad_dev' } },
      { status: 200, body: { success: true } },
      { status: 200, body: { success: true } },
      { status: 200, body: { success: true } },
      { status: 200, body: { data: [] } },
      { status: 200, body: { id: 'act_123', currency: 'GBP' } },
    ]);
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http);
    const launch = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'Cell 1 — SaaS Founders',
          landingPageUrl: 'https://smallseedlabs.co.uk/',
          dailyBudget: 8,
          lifetimeBudget: 56,
          schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' },
          currency: 'GBP',
          platform: 'meta',
          targeting: { geolocations: ['GB'], interests: ['SaaS'], ageMin: 24, ageMax: 55 } as never,
          creative: {
            type: 'IMAGE',
            headline: 'Automate enterprise ops',
            body: 'Applied AI workflows.',
            mediaUrl: 'https://smallseedlabs.co.uk/hero.png',
          },
        },
      })
    );
    expect(launch.kind).toBe('success');
    const adSetReq = JSON.parse(http.calls[5]!.body ?? '{}');
    expect(adSetReq.targeting).toEqual({
      geo_locations: { countries: ['GB'] },
      targeting_automation: { advantage_audience: 0 },
      age_min: 24,
      age_max: 55,
      flexible_spec: [{ interests: [{ id: '6003139266461', name: 'SaaS' }] }],
    });
    const crReq = JSON.parse(http.calls[6]!.body ?? '{}');
    expect(crReq.object_story_spec.link_data.picture).toBe('https://smallseedlabs.co.uk/hero.png');
    expect(crReq.object_story_spec.link_data.image_hash).toBeUndefined();

    const resume = await adapter.mutate({
      workspaceId: 'ws_1',
      userId: 'u_1',
      verb: 'ads.resume_campaign',
      platform: 'meta',
      probaCampaignId: 'pc_meta_1',
      providerCampaignId: 'meta_cmp_dev',
      providerAdGroupId: 'meta_set_dev',
      providerAdId: 'meta_ad_dev',
      args: { verb: 'ads.resume_campaign', probaCampaignId: 'pc_meta_1' },
    });
    expect(resume.kind).toBe('success');
    expect(JSON.parse(http.calls[8]!.body ?? '{}')).toEqual({ status: 'ACTIVE' });
    expect(JSON.parse(http.calls[9]!.body ?? '{}')).toEqual({ status: 'ACTIVE' });
    expect(JSON.parse(http.calls[10]!.body ?? '{}')).toEqual({ status: 'ACTIVE' });

    const zeroMetrics = await adapter.fetchCampaignMetrics({
      workspaceId: 'ws_1',
      userId: 'u_1',
      probaCampaignId: 'pc_meta_1',
      providerAccountId: 'act_123',
      providerCampaignId: 'meta_cmp_dev',
      periodStart: '2026-11-28T00:00:00.000Z',
      periodEnd: '2026-11-28T11:00:00.000Z',
      granularity: 'day',
      timezone: 'UTC',
      fetchedAt: '2026-11-28T11:05:00.000Z',
      reportMaxPages: 1,
    });
    expect(zeroMetrics).toMatchObject({
      kind: 'ok',
      observations: [{ platform: 'meta', metrics: { impressions: 0, clicks: 0, spend: 0, conversions: 0 }, currency: 'GBP' }],
    });
  });
});

describe('G1 invariant: Meta creates are PAUSED, capped and end-dated', () => {
  const okScript = () =>
    new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1, currency: 'GBP' } },
      { status: 200, body: { data: [{ id: 'page_1' }] } },
      { status: 200, body: { images: { a: { hash: 'h1' } } } },
      { status: 200, body: { id: 'meta_cmp_9' } },
      { status: 200, body: { id: 'meta_set_9' } },
      { status: 200, body: { id: 'meta_cr_9' } },
      { status: 200, body: { id: 'meta_ad_9' } },
    ]);
  const args = {
    verb: 'ads.create_campaign' as const,
    name: 'Capped',
    landingPageUrl: 'https://smallseedlabs.co.uk/',
    dailyBudget: 3,
    currency: 'GBP',
    platform: 'meta' as const,
    approvalToken: 'tok-0123456789abcdef',
    targeting: { geolocations: ['GB'] },
    creative: { type: 'IMAGE' as const, headline: 'h', body: 'b', mediaUrl: 'https://smallseedlabs.co.uk/a.png' },
  };

  it('refuses a create without lifetimeBudget/end date and never calls /campaigns, even with AUTO_ACTIVATE_ON_LAUNCH=true', async () => {
    process.env.AUTO_ACTIVATE_ON_LAUNCH = 'true';
    try {
      const http = okScript();
      const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: '123' }, http);
      const out = await adapter.mutate(createCommand({ args }));
      expect(out).toMatchObject({ kind: 'refused', code: 'missing_spend_cap' });
      expect(http.calls.some((c) => c.url.includes('/campaigns'))).toBe(false);
    } finally {
      delete process.env.AUTO_ACTIVATE_ON_LAUNCH;
    }
  });

  it('creates campaign, ad set and ad PAUSED with lifetime_budget and end_time even with AUTO_ACTIVATE_ON_LAUNCH=true', async () => {
    process.env.AUTO_ACTIVATE_ON_LAUNCH = 'true';
    try {
      const http = okScript();
      const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: '123' }, http);
      const out = await adapter.mutate(
        createCommand({ args: { ...args, lifetimeBudget: 15, schedule: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-06T00:00:00Z' } } })
      );
      expect(out.kind).toBe('success');
      const bodies = http.calls.filter((c) => c.method === 'POST').map((c) => JSON.parse(c.body ?? '{}'));
      for (const b of bodies.filter((x) => 'status' in x)) expect(b.status).toBe('PAUSED');
      const adset = bodies.find((b) => 'lifetime_budget' in b);
      expect(adset?.lifetime_budget).toBe(1500);
      expect(adset?.end_time).toBe('2026-12-06T00:00:00Z');
      expect(bodies.some((b) => 'daily_budget' in b)).toBe(false);
    } finally {
      delete process.env.AUTO_ACTIVATE_ON_LAUNCH;
    }
  });
});

describe('Meta Insights currency', () => {
  const query = {
    workspaceId: 'ws_1', userId: 'u_1', probaCampaignId: 'pc_1', providerAccountId: 'act_123', providerCampaignId: 'cmp_1',
    periodStart: '2026-11-28T00:00:00.000Z', periodEnd: '2026-11-28T23:59:59.000Z', granularity: 'day' as const, timezone: 'UTC',
    fetchedAt: '2026-11-28T12:00:00.000Z', reportMaxPages: 1,
  };

  it('labels spend in the ad account currency (GBP), not a hard-coded USD', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: [{ date_start: '2026-11-28', impressions: '2400', clicks: '41', spend: '3.00', reach: '1900' }] } },
      { status: 200, body: { id: 'act_123', currency: 'gbp' } },
    ]);
    const res = await new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http).fetchCampaignMetrics(query);
    expect(res).toMatchObject({ kind: 'ok', observations: [{ currency: 'GBP', metrics: { impressions: 2400, clicks: 41, spend: 3, reach: 1900 } }] });
  });

  it('fails closed when the account currency cannot be read', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: [{ date_start: '2026-11-28', impressions: '1', clicks: '0', spend: '0.10' }] } },
      { status: 500, body: { error: { message: 'down' } } },
    ]);
    const res = await new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http).fetchCampaignMetrics(query);
    expect(res).toMatchObject({ kind: 'refused', code: 'provider_unavailable' });
  });

  it('refuses ads.create_campaign with currency_mismatch when account currency differs from campaign currency', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1, currency: 'AED' } },
    ]);
    const res = await new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http).mutate(
      createCommand({
        args: {
          ...createCommand().args,
          currency: 'GBP',
        },
      })
    );
    expect(res).toMatchObject({ kind: 'refused', code: 'currency_mismatch' });
    expect(http.calls).toHaveLength(1);
  });

  it('refuses ads.create_campaign fail-closed when account currency is missing', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1 } },
    ]);
    const res = await new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http).mutate(createCommand());
    expect(res).toMatchObject({ kind: 'refused', code: 'provider_unavailable' });
    expect(http.calls).toHaveLength(1);
  });

  it('allows ads.update_campaign with sub-1 dailyBudget when currency matches and refuses currency_mismatch', async () => {
    const httpOk = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', currency: 'GBP' } },
      { status: 200, body: { id: 'set_1', daily_budget: '100' } },
      { status: 200, body: { success: true } },
    ]);
    const okRes = await new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, httpOk).mutate({
      workspaceId: 'ws_1',
      userId: 'u_1',
      verb: 'ads.update_campaign',
      platform: 'meta',
      probaCampaignId: 'pc_1',
      providerCampaignId: 'cmp_1',
      providerAdGroupId: 'set_1',
      currency: 'GBP',
      args: { verb: 'ads.update_campaign', probaCampaignId: 'pc_1', dailyBudget: 0.75 },
    });
    expect(okRes.kind).toBe('success');
    expect(JSON.parse(httpOk.calls[2]!.body ?? '{}').daily_budget).toBe(75);

    const httpLifetime = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', currency: 'GBP' } },
      { status: 200, body: { id: 'set_1', lifetime_budget: '1000', end_time: '2026-12-01T00:00:00Z' } },
      { status: 200, body: { success: true } },
    ]);
    const ltRes = await new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, httpLifetime).mutate({
      workspaceId: 'ws_1',
      userId: 'u_1',
      verb: 'ads.update_campaign',
      platform: 'meta',
      probaCampaignId: 'pc_1',
      providerCampaignId: 'cmp_1',
      providerAdGroupId: 'set_1',
      currency: 'GBP',
      args: { verb: 'ads.update_campaign', probaCampaignId: 'pc_1', lifetimeBudget: 12.5 },
    });
    expect(ltRes.kind).toBe('success');
    const ltBody = JSON.parse(httpLifetime.calls[2]!.body ?? '{}');
    expect(ltBody.lifetime_budget).toBe(1250);
    expect(ltBody.daily_budget).toBeUndefined();

    const httpMismatch = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', currency: 'AED' } },
    ]);
    const mismatchRes = await new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, httpMismatch).mutate({
      workspaceId: 'ws_1',
      userId: 'u_1',
      verb: 'ads.update_campaign',
      platform: 'meta',
      probaCampaignId: 'pc_1',
      providerCampaignId: 'cmp_1',
      providerAdGroupId: 'set_1',
      currency: 'GBP',
      args: { verb: 'ads.update_campaign', probaCampaignId: 'pc_1', dailyBudget: 2 },
    });
    expect(mismatchRes).toMatchObject({ kind: 'refused', code: 'currency_mismatch' });
    expect(httpMismatch.calls).toHaveLength(1);
  });

  it('platformMinimums selects the row matching the ad account currency instead of blindly taking data[0]', async () => {
    const http = new ScriptedHttpTransport([
      {
        status: 200,
        body: {
          data: [
            { currency: 'AED', min_daily_budget_imps: 369, min_daily_budget_high_freq: 1845 },
            { currency: 'GBP', min_daily_budget_imps: 75, min_daily_budget_high_freq: 372 },
          ],
        },
      },
      { status: 200, body: { id: 'act_123', currency: 'GBP' } },
    ]);
    const res = await new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http).platformMinimums('ws_1');
    expect(res).toMatchObject({
      ok: true,
      platform: 'meta',
      currency: 'GBP',
      fields: { min_daily_budget_imps: 0.75, min_daily_budget_high_freq: 3.72 },
    });
  });
});
