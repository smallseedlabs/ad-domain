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
      { status: 200, body: { id: 'act_123', account_status: 1 } },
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
      { status: 200, body: { id: 'act_123', account_status: 1 } },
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
      { status: 200, body: { id: 'act_123', account_status: 1 } },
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
      { status: 200, body: { id: 'act_123', account_status: 1 } },
      { status: 200, body: { data: [{ id: 'page_1', name: 'SmallSeed' }] } },
    ]));
    const missingGeo = await adapter.mutate(
      createCommand({
        args: {
          verb: 'ads.create_campaign',
          name: 'No Geo',
          landingPageUrl: 'https://smallseedlabs.co.uk/',
          dailyBudget: 15,
          currency: 'USD',
          platform: 'meta',
          creative: { type: 'TEXT', headline: 'Hi', body: 'Body', textFormat: 'PLAIN_TEXT' },
        },
      })
    );
    expect(missingGeo).toMatchObject({ kind: 'refused', code: 'missing_targeting' });

    const adapterNoBudget = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1 } },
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
      { status: 200, body: { id: 'act_123', account_status: 1 } },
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
    expect(adSetBody.targeting).toEqual({ geo_locations: { countries: ['GB'] } });
    expect(JSON.parse(http.calls[5]!.body ?? '{}').status).toBe('PAUSED');
  });

  it('falls back to link_data.picture when /adimages lacks capability (#3) and resolves interest targeting + full resume', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1 } },
      { status: 200, body: { data: [{ id: 'page_1', name: 'SmallSeed' }] } },
      { status: 400, body: { error: { code: 3, message: '(#3) Application does not have the capability to make this API call.' } } },
      { status: 200, body: { id: 'meta_cmp_dev' } },
      { status: 200, body: { data: [{ id: '6003139266461', name: 'SaaS' }] } },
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

describe('MetaAdsAdapter: boost an existing Instagram Reel', () => {
  const reelCommand = () =>
    createCommand({
      args: {
        verb: 'ads.create_campaign',
        name: 'Reel boost',
        landingPageUrl: 'https://www.instagram.com/reel/DAbc123xyz/',
        dailyBudget: 3,
        lifetimeBudget: 15,
        currency: 'GBP',
        platform: 'meta',
        targeting: { geolocations: ['GB'] },
        creative: { type: 'EXISTING_POST', network: 'instagram', format: 'reel', permalink: 'https://www.instagram.com/reel/DAbc123xyz/', shortcode: 'DAbc123xyz' },
      },
    });

  it('finds the operator’s own Reel, checks it can be boosted, and launches PAUSED for ThruPlay views with nothing uploaded', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1 } },
      { status: 200, body: { data: [{ id: '1000000001', name: 'SmallSeed' }] } },
      { status: 200, body: { instagram_business_account: { id: '17841400000000001' } } },
      { status: 200, body: { data: [{ id: '17900000000000009', permalink: 'https://www.instagram.com/p/Zzz999/' }], paging: { cursors: { after: 'c1' }, next: 'https://graph.facebook.com/next' } } },
      { status: 200, body: { data: [{ id: '17900000000000042', permalink: 'https://www.instagram.com/reel/DAbc123xyz/', media_product_type: 'REELS' }] } },
      { status: 200, body: { id: '17900000000000042', media_product_type: 'REELS', boost_eligibility_info: { eligible_to_boost: true } } },
      { status: 200, body: { id: 'cmp_reel' } },
      { status: 200, body: { id: 'set_reel' } },
      { status: 200, body: { id: 'cr_reel' } },
      { status: 200, body: { id: 'ad_reel' } },
    ]);
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http);
    const out = await adapter.mutate(reelCommand());
    expect(out).toMatchObject({ kind: 'success', mapping: { providerCampaignId: 'cmp_reel', providerAdId: 'ad_reel', clickUrlPushed: false } });

    const urls = http.calls.map((c) => c.url);
    expect(urls[3]).toContain('/17841400000000001/media?');
    expect(urls[4]).toContain('after=c1');
    expect(urls.some((u) => /adimages|advideos/.test(u))).toBe(false);

    const campaign = JSON.parse(http.calls[6]!.body ?? '{}');
    expect(campaign).toMatchObject({ objective: 'OUTCOME_ENGAGEMENT', status: 'PAUSED' });
    const adSet = JSON.parse(http.calls[7]!.body ?? '{}');
    expect(adSet).toMatchObject({ optimization_goal: 'THRUPLAY', billing_event: 'IMPRESSIONS', destination_type: 'ON_VIDEO', status: 'PAUSED' });
    expect(adSet.targeting).toEqual({ geo_locations: { countries: ['GB'] }, publisher_platforms: ['instagram'], instagram_positions: ['reels', 'stream'] });
    const creative = JSON.parse(http.calls[8]!.body ?? '{}');
    expect(creative).toEqual({
      name: 'Reel boost Creative',
      object_id: '1000000001',
      instagram_user_id: '17841400000000001',
      source_instagram_media_id: '17900000000000042',
    });
    expect(JSON.parse(http.calls[9]!.body ?? '{}').status).toBe('PAUSED');
  });

  it('refuses an ineligible Reel before any campaign is created', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1 } },
      { status: 200, body: { data: [{ id: '1000000001', name: 'SmallSeed' }] } },
      { status: 200, body: { instagram_business_account: { id: '17841400000000001' } } },
      { status: 200, body: { data: [{ id: '17900000000000042', permalink: 'https://www.instagram.com/reel/DAbc123xyz/' }] } },
      { status: 200, body: { id: '17900000000000042', media_product_type: 'REELS', boost_eligibility_info: { eligible_to_boost: false, boost_ineligible_reason: 'copyrighted music' } } },
    ]);
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http);
    const out = await adapter.mutate(reelCommand());
    expect(out).toMatchObject({ kind: 'refused', code: 'post_not_boostable' });
    expect(http.calls.some((c) => c.url.includes('/campaigns'))).toBe(false);
  });

  it('refuses when no Instagram professional account is linked, before any campaign', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1 } },
      { status: 200, body: { data: [{ id: '1000000001', name: 'SmallSeed' }] } },
      { status: 200, body: {} },
      { status: 200, body: { data: [] } },
    ]);
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http);
    const out = await adapter.mutate(reelCommand());
    expect(out).toMatchObject({ kind: 'refused', code: 'missing_instagram_account' });
    expect(http.calls.some((c) => c.url.includes('/campaigns'))).toBe(false);
  });

  it('refuses a Facebook post that is not on the advertising Page', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { id: 'act_123', account_status: 1 } },
      { status: 200, body: { data: [{ id: '1000000001', name: 'SmallSeed' }] } },
    ]);
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http);
    const cmd = reelCommand();
    cmd.args.creative = { type: 'EXISTING_POST', network: 'facebook', format: 'post', postId: '9999999999_2000000002' };
    expect(await adapter.mutate(cmd)).toMatchObject({ kind: 'refused', code: 'post_not_owned' });
    expect(http.calls.some((c) => c.url.includes('/campaigns'))).toBe(false);
  });

  it('reports Reel plays as videoViews in the account currency', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: [{ date_start: '2026-11-28', impressions: '2400', clicks: '0', spend: '3.00', reach: '1900', video_play_actions: [{ action_type: 'video_view', value: '1650' }] }] } },
      { status: 200, body: { id: 'act_123', currency: 'GBP' } },
    ]);
    const adapter = new MetaAdsAdapter({ accessToken: 'tok', adAccountId: 'act_123' }, http);
    const res = await adapter.fetchCampaignMetrics({
      workspaceId: 'ws_1', userId: 'u_1', probaCampaignId: 'pc_1', providerAccountId: 'act_123', providerCampaignId: 'cmp_reel',
      periodStart: '2026-11-28T00:00:00.000Z', periodEnd: '2026-11-28T23:59:59.000Z', granularity: 'day', timezone: 'UTC',
      fetchedAt: '2026-11-28T12:00:00.000Z', reportMaxPages: 1,
    });
    expect(res).toMatchObject({ kind: 'ok', observations: [{ currency: 'GBP', metrics: { impressions: 2400, reach: 1900, videoViews: 1650, spend: 3 } }] });
  });
});
