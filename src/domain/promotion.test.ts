import { describe, expect, it } from 'vitest';
import { RequestValidationError } from '../errors.js';
import { instagramShortcode, parseAdsCreative } from './creative.js';
import { promotedAssetKind, resolveMetaPromotion } from './promotion.js';
import { parseVerbArgs } from './verbs.js';
import { FIXTURE_LANDING_PAGE_URL, FIXTURE_RESEARCH_ACCEPTANCE } from '../testing/config.js';

const reel = parseAdsCreative({ type: 'EXISTING_POST', network: 'instagram', format: 'reel', permalink: 'https://www.instagram.com/reel/DAbc123xyz/' });
const igPost = parseAdsCreative({ type: 'EXISTING_POST', network: 'instagram', format: 'post', mediaId: '17900000000000001' });
const fbPost = parseAdsCreative({ type: 'EXISTING_POST', network: 'facebook', postId: '1000000001_2000000002' });
const image = parseAdsCreative({ type: 'IMAGE', headline: 'h', mediaUrl: 'https://example.com/a.png' });

describe('promote an existing asset: asset -> objective, goal, placements, creative source', () => {
  it('maps every asset kind through one table', () => {
    expect(promotedAssetKind(reel)).toBe('instagram_reel');
    expect(promotedAssetKind(igPost)).toBe('instagram_post');
    expect(promotedAssetKind(fbPost)).toBe('facebook_post');
    expect(promotedAssetKind(image)).toBe('landing_page');
    expect(promotedAssetKind(undefined)).toBe('landing_page');
  });

  it('Reel boost defaults to video views: ENGAGEMENT + THRUPLAY on Instagram Reels/feed, existing media, no link', () => {
    const r = resolveMetaPromotion({ creative: reel });
    expect(r).toEqual({
      ok: true,
      plan: {
        asset: 'instagram_reel',
        objective: 'OUTCOME_ENGAGEMENT',
        optimizationGoal: 'THRUPLAY',
        billingEvent: 'IMPRESSIONS',
        destinationType: 'ON_VIDEO',
        placements: { publisher_platforms: ['instagram'], instagram_positions: ['reels', 'stream'] },
        creativeSource: 'existing_instagram_media',
        pushesLandingUrl: false,
      },
    });
  });

  it('Reel boost for reach/impressions uses AWARENESS', () => {
    const reach = resolveMetaPromotion({ creative: reel, objective: 'OUTCOME_AWARENESS' });
    expect(reach.ok && reach.plan.optimizationGoal).toBe('REACH');
    const imps = resolveMetaPromotion({ creative: reel, objective: 'OUTCOME_AWARENESS', optimizationGoal: 'IMPRESSIONS' });
    expect(imps.ok && imps.plan.optimizationGoal).toBe('IMPRESSIONS');
  });

  it('Instagram and Facebook posts default to post engagement on their own network', () => {
    const ig = resolveMetaPromotion({ creative: igPost });
    expect(ig.ok && [ig.plan.optimizationGoal, ig.plan.destinationType, ig.plan.placements?.publisher_platforms]).toEqual(['POST_ENGAGEMENT', 'ON_POST', ['instagram']]);
    const fb = resolveMetaPromotion({ creative: fbPost });
    expect(fb.ok && [fb.plan.creativeSource, fb.plan.placements?.publisher_platforms]).toEqual(['existing_facebook_post', ['facebook']]);
  });

  it('a landing page / product / idea page keeps the link-ad behaviour', () => {
    const r = resolveMetaPromotion({ creative: image });
    expect(r.ok && r.plan).toMatchObject({ asset: 'landing_page', objective: 'OUTCOME_TRAFFIC', optimizationGoal: 'LINK_CLICKS', creativeSource: 'new_link_ad', pushesLandingUrl: true });
    expect(r.ok && r.plan.placements).toBeUndefined();
  });

  it('refuses combinations that do not fit the asset (fail closed, before any provider call)', () => {
    expect(resolveMetaPromotion({ creative: reel, objective: 'OUTCOME_TRAFFIC' }).ok).toBe(false);
    expect(resolveMetaPromotion({ creative: reel, objective: 'OUTCOME_SALES' }).ok).toBe(false);
    expect(resolveMetaPromotion({ creative: reel, optimizationGoal: 'LINK_CLICKS' }).ok).toBe(false);
    expect(resolveMetaPromotion({ creative: reel, billingEvent: 'LINK_CLICKS' }).ok).toBe(false);
    expect(resolveMetaPromotion({ creative: image, optimizationGoal: 'THRUPLAY' }).ok).toBe(false);
  });
});

describe('EXISTING_POST creative', () => {
  it('derives the shortcode only from an Instagram link', () => {
    expect(instagramShortcode('https://www.instagram.com/reel/DAbc123xyz/')).toBe('DAbc123xyz');
    expect(instagramShortcode('https://instagram.com/p/DAbc123xyz/?igsh=abc')).toBe('DAbc123xyz');
    expect(instagramShortcode('https://www.instagram.com/sangam/reel/DAbc123xyz')).toBe('DAbc123xyz');
    expect(instagramShortcode('https://evil.example/reel/DAbc123xyz/')).toBeUndefined();
    expect(instagramShortcode('http://www.instagram.com/reel/DAbc123xyz/')).toBeUndefined();
  });

  it('overwrites a caller-supplied shortcode with the one in the link', () => {
    const c = parseAdsCreative({ type: 'EXISTING_POST', network: 'instagram', format: 'reel', permalink: 'https://www.instagram.com/reel/DAbc123xyz/', shortcode: 'other' });
    expect(c.type === 'EXISTING_POST' && c.shortcode).toBe('DAbc123xyz');
  });

  it('refuses links that are not Instagram, and Facebook posts without a post id', () => {
    expect(() => parseAdsCreative({ type: 'EXISTING_POST', network: 'instagram', permalink: 'https://example.com/x' })).toThrow(RequestValidationError);
    expect(() => parseAdsCreative({ type: 'EXISTING_POST', network: 'instagram' })).toThrow(RequestValidationError);
    expect(() => parseAdsCreative({ type: 'EXISTING_POST', network: 'facebook' })).toThrow(RequestValidationError);
    expect(() => parseAdsCreative({ type: 'EXISTING_POST', network: 'facebook', permalink: 'https://www.instagram.com/reel/DAbc123xyz/', postId: '1000000001_2000000002' })).toThrow(RequestValidationError);
  });

  it('is Meta-only, and an unfit objective is refused at parse time', () => {
    const base = {
      name: 'n',
      landingPageUrl: FIXTURE_LANDING_PAGE_URL,
      dailyBudget: 3,
      currency: 'gbp',
      creative: { type: 'EXISTING_POST', network: 'instagram', format: 'reel', permalink: 'https://www.instagram.com/reel/DAbc123xyz/' },
      researchAcceptance: FIXTURE_RESEARCH_ACCEPTANCE,
    };
    expect(() => parseVerbArgs('ads.create_campaign', { ...base, platform: 'reddit' })).toThrow(/Meta-only/);
    expect(() => parseVerbArgs('ads.create_campaign', { ...base, platform: 'meta', objective: 'OUTCOME_TRAFFIC' })).toThrow(RequestValidationError);
    const ok = parseVerbArgs('ads.create_campaign', { ...base, platform: 'meta', objective: 'OUTCOME_ENGAGEMENT', optimizationGoal: 'THRUPLAY' });
    expect(ok.creative).toMatchObject({ type: 'EXISTING_POST', shortcode: 'DAbc123xyz' });
  });
});
