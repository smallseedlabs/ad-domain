import { z } from 'zod';
import { RequestValidationError } from '../errors.js';
import { researchAcceptanceBindingSchema, type ResearchAcceptanceBinding } from '../protocol.js';
import { AD_PLATFORMS, type AdsVerb } from '../types/http.js';
import { parseAdsCreative, REDDIT_POST_ID, REDDIT_PROFILE_ID, type AdsCreative } from './creative.js';
import { parseAdsSchedule, parseAdsTargeting, type AdsSchedule, type AdsTargeting } from './targeting.js';
import { assertLandingPageUrl } from './url.js';
import { resolveMetaPromotion } from './promotion.js';

export type SpendClass = 'none' | 'safety_decrease' | 'spend_increase';

export function canonicalVerb(verb: string): AdsVerb {
  if (verb.startsWith('ads.')) return verb as AdsVerb;
  return `ads.${verb}` as AdsVerb;
}

export function spendClassFor(verb: string, args: Record<string, unknown>): SpendClass {
  const name = canonicalVerb(verb);
  if (name === 'ads.pause_campaign') return 'safety_decrease';
  if (name === 'ads.create_campaign' || name === 'ads.resume_campaign') return 'spend_increase';
  if (name === 'ads.update_campaign') {
    return typeof args.dailyBudget === 'number' ? 'spend_increase' : 'none';
  }
  return 'spend_increase';
}

/** Gateway attestation for the accepted research artifact (see research-acceptance.ts). */
export const researchAttestationSchema = z
  .object({
    status: z.literal('accepted'),
    landingPageUrl: z.string().min(1).max(2048),
    acceptedAt: z.iso.datetime(),
    sourceCount: z.number().int().nonnegative().max(64),
    findingCount: z.number().int().nonnegative().max(64),
  })
  .strict();
export type ResearchAttestation = z.infer<typeof researchAttestationSchema>;

const createArgsSchema = z
  .object({
    name: z.string().min(1).max(200),
    landingPageUrl: z.string().min(1).max(2048),
    dailyBudget: z.number().finite().positive(),
    lifetimeBudget: z.number().finite().positive().optional(),
    approvalToken: z.string().min(16).max(256).optional(),
    currency: z.string().length(3),
    platform: z.enum(AD_PLATFORMS),
    bidStrategy: z.enum(['LOWEST_COST_WITHOUT_CAP', 'LOWEST_COST_WITH_BID_CAP', 'COST_CAP']).optional(),
    bidAmount: z.number().finite().positive().optional(),
    objective: z.enum(['OUTCOME_TRAFFIC', 'OUTCOME_AWARENESS', 'OUTCOME_ENGAGEMENT', 'OUTCOME_LEADS', 'OUTCOME_SALES']).optional(),
    optimizationGoal: z.enum(['LINK_CLICKS', 'LANDING_PAGE_VIEWS', 'IMPRESSIONS', 'REACH', 'OFFSITE_CONVERSIONS', 'THRUPLAY', 'POST_ENGAGEMENT']).optional(),
    billingEvent: z.enum(['IMPRESSIONS', 'LINK_CLICKS']).optional(),
    ctaType: z
      .enum(['LEARN_MORE', 'WATCH_NOW', 'VIEW_MORE', 'SIGN_UP', 'SHOP_NOW', 'GET_QUOTE', 'DOWNLOAD', 'SUBSCRIBE', 'APPLY_NOW'])
      .optional(),
    expectedVersion: z.number().int().positive().optional(),
    providerAccountId: z.string().min(1).max(128).optional(),
    providerProfileId: z.string().regex(REDDIT_PROFILE_ID, 'providerProfileId must be a Reddit profile id').optional(),
    providerPostId: z.string().regex(REDDIT_POST_ID, 'providerPostId must be an existing Reddit post id (t3_…)').optional(),
    creative: z.unknown().optional(),
    targeting: z.unknown().optional(),
    schedule: z.unknown().optional(),
    researchAcceptance: researchAcceptanceBindingSchema,
    researchAttestation: researchAttestationSchema.optional(),
  })
  .strict();

const updateArgsSchema = z
  .object({
    probaCampaignId: z.string().min(1).max(128),
    name: z.string().min(1).max(200).optional(),
    dailyBudget: z.number().finite().positive().optional(),
    landingPageUrl: z.string().min(1).max(2048).optional(),
    expectedVersion: z.number().int().positive().optional(),
    providerAccountId: z.string().min(1).max(128).optional(),
  })
  .strict();

const idArgsSchema = z
  .object({
    probaCampaignId: z.string().min(1).max(128),
    expectedVersion: z.number().int().positive().optional(),
    providerAccountId: z.string().min(1).max(128).optional(),
  })
  .strict();

export interface ParsedAdsArgs {
  verb: 'ads.create_campaign' | 'ads.update_campaign' | 'ads.pause_campaign' | 'ads.resume_campaign';
  name?: string;
  landingPageUrl?: string;
  dailyBudget?: number;
  currency?: string;
  platform?: (typeof AD_PLATFORMS)[number];
  bidStrategy?: 'LOWEST_COST_WITHOUT_CAP' | 'LOWEST_COST_WITH_BID_CAP' | 'COST_CAP';
  bidAmount?: number;
  objective?: 'OUTCOME_TRAFFIC' | 'OUTCOME_AWARENESS' | 'OUTCOME_ENGAGEMENT' | 'OUTCOME_LEADS' | 'OUTCOME_SALES';
  lifetimeBudget?: number;
  approvalToken?: string;
  optimizationGoal?: 'LINK_CLICKS' | 'LANDING_PAGE_VIEWS' | 'IMPRESSIONS' | 'REACH' | 'OFFSITE_CONVERSIONS' | 'THRUPLAY' | 'POST_ENGAGEMENT';
  billingEvent?: 'IMPRESSIONS' | 'LINK_CLICKS';
  ctaType?: 'LEARN_MORE' | 'WATCH_NOW' | 'VIEW_MORE' | 'SIGN_UP' | 'SHOP_NOW' | 'GET_QUOTE' | 'DOWNLOAD' | 'SUBSCRIBE' | 'APPLY_NOW';
  probaCampaignId?: string;
  expectedVersion?: number;
  providerAccountId?: string;
  providerProfileId?: string;
  providerPostId?: string;
  creative?: AdsCreative;
  targeting?: AdsTargeting;
  schedule?: AdsSchedule;
  researchAcceptance?: ResearchAcceptanceBinding;
  researchAttestation?: ResearchAttestation;
}

export function parseVerbArgs(verb: string, raw: Record<string, unknown>): ParsedAdsArgs {
  if (typeof raw.providerCampaignId === 'string' || typeof raw.providerAdId === 'string') {
    throw new RequestValidationError('pass probaCampaignId only; provider resource ids are mapped by this domain');
  }
  const name = canonicalVerb(verb);
  if (name === 'ads.create_campaign') {
    const parsed = createArgsSchema.safeParse(raw);
    if (!parsed.success) throw new RequestValidationError(parsed.error.issues[0]?.message ?? 'invalid create args');
    const hasPost = Boolean(parsed.data.providerPostId);
    const hasCreative = parsed.data.creative !== undefined;
    if (hasPost && hasCreative) {
      throw new RequestValidationError(
        'pass either creative (Ads will create a structured post job) or providerPostId (existing t3_), not both'
      );
    }
    if (!hasPost && !hasCreative) {
      throw new RequestValidationError(
        'creative (approved copy/media) is required to create a Reddit structured post; providerPostId is only for an already-existing t3_. Neither was supplied.'
      );
    }
    const creative = hasCreative ? parseAdsCreative(parsed.data.creative) : undefined;
    if (creative?.type === 'EXISTING_POST' && parsed.data.platform !== 'meta') {
      throw new RequestValidationError(
        'creative.type EXISTING_POST (boost an Instagram/Facebook post) is Meta-only; boost an existing Reddit post with providerPostId'
      );
    }
    if (parsed.data.platform === 'meta') {
      // Fail before any provider call when the asset and the objective/goal do not fit.
      const promotion = resolveMetaPromotion({
        creative,
        objective: parsed.data.objective,
        optimizationGoal: parsed.data.optimizationGoal,
        billingEvent: parsed.data.billingEvent,
      });
      if (!promotion.ok) throw new RequestValidationError(promotion.message);
    }
    if (parsed.data.platform !== 'reddit' && parsed.data.platform !== 'meta' && (hasCreative || parsed.data.targeting !== undefined || parsed.data.schedule !== undefined)) {
      throw new RequestValidationError('creative, targeting, and schedule are supported for reddit and meta only in this slice');
    }
    return {
      verb: name,
      name: parsed.data.name,
      landingPageUrl: assertLandingPageUrl(parsed.data.landingPageUrl),
      dailyBudget: parsed.data.dailyBudget,
      lifetimeBudget: parsed.data.lifetimeBudget,
      approvalToken: parsed.data.approvalToken,
      currency: parsed.data.currency.toUpperCase(),
      platform: parsed.data.platform,
      bidStrategy: parsed.data.bidStrategy,
      bidAmount: parsed.data.bidAmount,
      objective: parsed.data.objective,
      optimizationGoal: parsed.data.optimizationGoal,
      billingEvent: parsed.data.billingEvent,
      ctaType: parsed.data.ctaType,
      expectedVersion: parsed.data.expectedVersion,
      providerAccountId: parsed.data.providerAccountId,
      providerProfileId: parsed.data.providerProfileId,
      providerPostId: parsed.data.providerPostId,
      creative,
      targeting: parseAdsTargeting(parsed.data.targeting),
      schedule: parseAdsSchedule(parsed.data.schedule),
      researchAcceptance: parsed.data.researchAcceptance,
      researchAttestation: parsed.data.researchAttestation
        ? {
            ...parsed.data.researchAttestation,
            landingPageUrl: assertLandingPageUrl(parsed.data.researchAttestation.landingPageUrl),
          }
        : undefined,
    };
  }
  if (name === 'ads.update_campaign') {
    const parsed = updateArgsSchema.safeParse(raw);
    if (!parsed.success) throw new RequestValidationError(parsed.error.issues[0]?.message ?? 'invalid update args');
    return {
      verb: name,
      probaCampaignId: parsed.data.probaCampaignId,
      name: parsed.data.name,
      dailyBudget: parsed.data.dailyBudget,
      landingPageUrl: parsed.data.landingPageUrl === undefined ? undefined : assertLandingPageUrl(parsed.data.landingPageUrl),
      expectedVersion: parsed.data.expectedVersion,
      providerAccountId: parsed.data.providerAccountId,
    };
  }
  if (name === 'ads.pause_campaign' || name === 'ads.resume_campaign') {
    const parsed = idArgsSchema.safeParse(raw);
    if (!parsed.success) throw new RequestValidationError(parsed.error.issues[0]?.message ?? 'invalid campaign args');
    return {
      verb: name,
      probaCampaignId: parsed.data.probaCampaignId,
      expectedVersion: parsed.data.expectedVersion,
      providerAccountId: parsed.data.providerAccountId,
    };
  }
  throw new RequestValidationError(`verb ${verb} is not supported`);
}
