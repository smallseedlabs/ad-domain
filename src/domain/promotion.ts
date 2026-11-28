import type { AdsCreative } from './creative.js';
import { resolveMetaObjective, type MetaObjective } from './objectives.js';
import type { ParsedAdsArgs } from './verbs.js';

/**
 * "Promote an asset": every launch boosts one asset. The asset decides the objective, the
 * optimisation goal, the placements and where the creative comes from. One table, so a new asset
 * type is one row here plus its creative source in the adapter, never a one-off code path.
 *
 * - landing_page: a site, product page, startup idea page. New link ad built from approved copy
 *   (IMAGE/TEXT/VIDEO creative). Existing behaviour, unchanged.
 * - instagram_reel / instagram_post / facebook_post: something the operator already published.
 *   Meta boosts the original (source_instagram_media_id / object_story_id); Proba publishes nothing.
 * - Reddit existing posts already go through providerPostId (t3_) in the Reddit adapter.
 *
 * Sources: Marketing API ad set destination_type + ODAX objective table
 * (developers.facebook.com/docs/marketing-api/adset/destination_type), video ads THRUPLAY
 * (docs/marketing-api/guides/videoads), use posts as Instagram ads
 * (docs/instagram/ads-api/guides/use-posts-as-ads).
 */
export type PromotedAssetKind = 'landing_page' | 'instagram_reel' | 'instagram_post' | 'facebook_post';
export type CreativeSource = 'new_link_ad' | 'existing_instagram_media' | 'existing_facebook_post';
export type MetaOptimizationGoal = NonNullable<ParsedAdsArgs['optimizationGoal']> | 'POST_ENGAGEMENT';

export interface MetaPlacements {
  publisher_platforms: Array<'instagram' | 'facebook'>;
  instagram_positions?: Array<'stream' | 'reels' | 'explore'>;
  facebook_positions?: Array<'feed'>;
}

export interface MetaPromotionPlan {
  asset: PromotedAssetKind;
  objective: MetaObjective;
  optimizationGoal: MetaOptimizationGoal;
  billingEvent: 'IMPRESSIONS' | 'LINK_CLICKS';
  destinationType?: 'ON_VIDEO' | 'ON_POST';
  /** undefined = Advantage+ placements (Meta chooses). */
  placements?: MetaPlacements;
  creativeSource: CreativeSource;
  /** True when the ad carries the operator's landing URL as its click destination. */
  pushesLandingUrl: boolean;
}

export type PromotionResult = { ok: true; plan: MetaPromotionPlan } | { ok: false; message: string };

export function promotedAssetKind(creative: AdsCreative | undefined): PromotedAssetKind {
  if (creative?.type !== 'EXISTING_POST') return 'landing_page';
  if (creative.network === 'facebook') return 'facebook_post';
  return creative.format === 'reel' ? 'instagram_reel' : 'instagram_post';
}

interface ExistingAssetRow {
  creativeSource: CreativeSource;
  placements: MetaPlacements;
  /** Objective -> allowed optimisation goals; the first is the default. */
  goals: Partial<Record<MetaObjective, { goals: MetaOptimizationGoal[]; destinationType?: 'ON_VIDEO' | 'ON_POST' }>>;
  defaultObjective: MetaObjective;
}

const EXISTING_ASSETS: Record<Exclude<PromotedAssetKind, 'landing_page'>, ExistingAssetRow> = {
  // Views: ThruPlay (15 s or the whole Reel) on Reels + feed. Reach/impressions for awareness.
  instagram_reel: {
    creativeSource: 'existing_instagram_media',
    placements: { publisher_platforms: ['instagram'], instagram_positions: ['reels', 'stream'] },
    defaultObjective: 'OUTCOME_ENGAGEMENT',
    goals: {
      OUTCOME_ENGAGEMENT: { goals: ['THRUPLAY'], destinationType: 'ON_VIDEO' },
      OUTCOME_AWARENESS: { goals: ['REACH', 'IMPRESSIONS'] },
    },
  },
  instagram_post: {
    creativeSource: 'existing_instagram_media',
    placements: { publisher_platforms: ['instagram'], instagram_positions: ['stream', 'explore'] },
    defaultObjective: 'OUTCOME_ENGAGEMENT',
    goals: {
      OUTCOME_ENGAGEMENT: { goals: ['POST_ENGAGEMENT'], destinationType: 'ON_POST' },
      OUTCOME_AWARENESS: { goals: ['REACH', 'IMPRESSIONS'] },
    },
  },
  facebook_post: {
    creativeSource: 'existing_facebook_post',
    placements: { publisher_platforms: ['facebook'], facebook_positions: ['feed'] },
    defaultObjective: 'OUTCOME_ENGAGEMENT',
    goals: {
      OUTCOME_ENGAGEMENT: { goals: ['POST_ENGAGEMENT'], destinationType: 'ON_POST' },
      OUTCOME_AWARENESS: { goals: ['REACH', 'IMPRESSIONS'] },
    },
  },
};

/** Goals that only make sense when boosting an existing post. */
const EXISTING_ONLY_GOALS: ReadonlySet<string> = new Set(['THRUPLAY', 'POST_ENGAGEMENT']);

export function resolveMetaPromotion(input: {
  creative?: AdsCreative;
  objective?: ParsedAdsArgs['objective'];
  optimizationGoal?: ParsedAdsArgs['optimizationGoal'];
  billingEvent?: ParsedAdsArgs['billingEvent'];
  conversionSignalVerified?: boolean;
}): PromotionResult {
  const asset = promotedAssetKind(input.creative);
  if (asset === 'landing_page') {
    if (input.optimizationGoal && EXISTING_ONLY_GOALS.has(input.optimizationGoal)) {
      return { ok: false, message: `optimizationGoal ${input.optimizationGoal} needs an existing post or Reel (creative.type EXISTING_POST)` };
    }
    return {
      ok: true,
      plan: {
        asset,
        objective: resolveMetaObjective({ objective: input.objective, conversionSignalVerified: input.conversionSignalVerified }),
        optimizationGoal: input.optimizationGoal ?? 'LINK_CLICKS',
        billingEvent: input.billingEvent ?? 'IMPRESSIONS',
        creativeSource: 'new_link_ad',
        pushesLandingUrl: true,
      },
    };
  }
  const row = EXISTING_ASSETS[asset];
  const objective = input.objective ?? row.defaultObjective;
  const fit = row.goals[objective as MetaObjective];
  if (!fit) {
    const allowed = Object.keys(row.goals).join(' or ');
    return { ok: false, message: `boosting an existing ${asset.replace('_', ' ')} runs as ${allowed}, not ${objective}` };
  }
  const goal = input.optimizationGoal ?? fit.goals[0]!;
  if (!fit.goals.includes(goal)) {
    return { ok: false, message: `optimizationGoal ${goal} does not fit ${objective} for an existing ${asset.replace('_', ' ')} (use ${fit.goals.join(' or ')})` };
  }
  if (input.billingEvent !== undefined && input.billingEvent !== 'IMPRESSIONS') {
    return { ok: false, message: 'boosting an existing post bills per IMPRESSIONS' };
  }
  return {
    ok: true,
    plan: {
      asset,
      objective: objective as MetaObjective,
      optimizationGoal: goal,
      billingEvent: 'IMPRESSIONS',
      ...(fit.destinationType ? { destinationType: fit.destinationType } : {}),
      placements: row.placements,
      creativeSource: row.creativeSource,
      pushesLandingUrl: false,
    },
  };
}
