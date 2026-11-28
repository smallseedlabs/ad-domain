import { z } from 'zod';
import { RequestValidationError } from '../errors.js';
import { assertLandingPageUrl } from './url.js';

export const REDDIT_POST_ID = /^t3_[A-Za-z0-9][A-Za-z0-9_]{1,127}$/;
export const REDDIT_PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,127}$/;

/** Official OpenAPI components_enums_call_to_action (null omitted). */
export const REDDIT_CALL_TO_ACTION = [
  'Apply Now',
  'Contact Us',
  'Download',
  'Get a Quote',
  'Get Showtimes',
  'Install',
  'Learn More',
  'Order Now',
  'Play Now',
  'Pre-order Now',
  'See Menu',
  'Shop Now',
  'Sign Up',
  'View More',
  'Watch Now',
  'Book Now',
  'Buy Tickets',
  'Get Directions',
  'Listen Now',
  'Read More',
  'Subscribe',
  'Visit Store',
  'Donate Now',
  'Remind Me',
] as const;

const imageCreativeSchema = z
  .object({
    type: z.literal('IMAGE'),
    headline: z.string().min(1).max(300),
    body: z.string().min(1).max(40_000).optional(),
    mediaUrl: z.string().min(1).max(2048),
    callToAction: z.enum(REDDIT_CALL_TO_ACTION).optional(),
  })
  .strict();

const textCreativeSchema = z
  .object({
    type: z.literal('TEXT'),
    headline: z.string().min(1).max(300),
    body: z.string().min(1).max(40_000),
    textFormat: z.enum(['PLAIN_TEXT']).default('PLAIN_TEXT'),
  })
  .strict();

/** Instagram media/user ids are numeric strings; a Facebook post id is <pageId>_<postId>. */
export const NUMERIC_ID = /^\d{5,32}$/;
export const FACEBOOK_POST_ID = /^\d{5,32}_\d{5,32}$/;
/** instagram.com/reel/<code>/, /reels/<code>/ or /p/<code>/ (Reels are also served under /p/). */
const INSTAGRAM_PERMALINK = /^https:\/\/(?:www\.)?instagram\.com\/(?:[A-Za-z0-9._]+\/)?(?:reel|reels|p)\/([A-Za-z0-9_-]{5,64})\/?(?:[?#].*)?$/;

/**
 * Promote an asset the operator ALREADY published (an Instagram Reel or post, or a Facebook Page
 * post). Proba uploads and publishes nothing for this creative; Meta boosts the original, so its
 * organic views, likes and comments stay on one post. Which objective, placements and creative
 * source each asset gets is decided in domain/promotion.ts.
 */
const existingPostCreativeSchema = z
  .object({
    type: z.literal('EXISTING_POST'),
    network: z.enum(['instagram', 'facebook']),
    format: z.enum(['reel', 'post']).default('post'),
    /** The link the operator pasted (Instagram). Resolved against their own media list. */
    permalink: z.string().min(1).max(2048).optional(),
    /** Instagram media id, when already known. */
    mediaId: z.string().regex(NUMERIC_ID, 'mediaId must be a numeric Instagram media id').optional(),
    instagramUserId: z.string().regex(NUMERIC_ID, 'instagramUserId must be a numeric Instagram user id').optional(),
    /** Facebook Page post id (<pageId>_<postId>). */
    postId: z.string().regex(FACEBOOK_POST_ID, 'postId must be a Facebook Page post id (<pageId>_<postId>)').optional(),
    /** Derived from permalink by parseAdsCreative; any caller value is overwritten. */
    shortcode: z.string().max(64).optional(),
  })
  .strict();

export const adsCreativeSchema = z.union([imageCreativeSchema, textCreativeSchema, existingPostCreativeSchema]);
export type ExistingPostCreative = z.infer<typeof existingPostCreativeSchema>;

/** The shortcode of an Instagram post/Reel link, or undefined when it is not one. */
export function instagramShortcode(link: unknown): string | undefined {
  if (typeof link !== 'string') return undefined;
  return INSTAGRAM_PERMALINK.exec(link.trim())?.[1];
}

export type AdsCreative = z.infer<typeof adsCreativeSchema>;

const CTA_FROM_ENUM: Record<string, (typeof REDDIT_CALL_TO_ACTION)[number]> = {
  APPLY_NOW: 'Apply Now',
  CONTACT_US: 'Contact Us',
  DOWNLOAD: 'Download',
  GET_QUOTE: 'Get a Quote',
  GET_A_QUOTE: 'Get a Quote',
  LEARN_MORE: 'Learn More',
  ORDER_NOW: 'Order Now',
  PLAY_NOW: 'Play Now',
  SHOP_NOW: 'Shop Now',
  SIGN_UP: 'Sign Up',
  VIEW_MORE: 'View More',
  WATCH_NOW: 'Watch Now',
  BOOK_NOW: 'Book Now',
  SUBSCRIBE: 'Subscribe',
};

function normalizeCallToAction(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return CTA_FROM_ENUM[trimmed.toUpperCase()] ?? trimmed;
}

export function parseAdsCreative(raw: unknown): AdsCreative {
  if (raw && typeof raw === 'object' && 'type' in raw) {
    const type = (raw as { type?: unknown }).type;
    if (type === 'VIDEO' || type === 'CAROUSEL' || type === 'PROMOTED_POST') {
      throw new RequestValidationError(
        `creative.type ${String(type)} is documented by Reddit Ads API v3 but is not implemented in this slice (extra media/card fields). Fail closed; no post job was sent.`
      );
    }
  }
  const normalized =
    raw && typeof raw === 'object' && !Array.isArray(raw) && 'callToAction' in raw && (raw as { callToAction?: unknown }).callToAction !== undefined
      ? { ...(raw as Record<string, unknown>), callToAction: normalizeCallToAction((raw as { callToAction?: unknown }).callToAction) }
      : raw;
  const parsed = adsCreativeSchema.safeParse(normalized);
  if (!parsed.success) {
    throw new RequestValidationError(parsed.error.issues[0]?.message ?? 'invalid creative');
  }
  if (parsed.data.type === 'IMAGE') {
    return { ...parsed.data, mediaUrl: assertLandingPageUrl(parsed.data.mediaUrl) };
  }
  if (parsed.data.type === 'EXISTING_POST') {
    const c = parsed.data;
    if (c.network === 'instagram') {
      if (c.postId) throw new RequestValidationError('postId is for a Facebook post; pass the Instagram link (permalink) or mediaId');
      const shortcode = c.permalink === undefined ? undefined : instagramShortcode(c.permalink);
      if (c.permalink !== undefined && !shortcode) {
        throw new RequestValidationError('permalink must be an https://www.instagram.com/reel/<code>/ or /p/<code>/ link to your own post');
      }
      if (!shortcode && !c.mediaId) throw new RequestValidationError('an Instagram post needs its link (permalink) or mediaId');
      return { ...c, shortcode };
    }
    if (c.mediaId || c.instagramUserId || c.permalink) {
      throw new RequestValidationError('a Facebook post is identified by postId (<pageId>_<postId>) only in this slice');
    }
    if (!c.postId) throw new RequestValidationError('a Facebook post needs postId (<pageId>_<postId>)');
    return { ...c, shortcode: undefined };
  }
  return parsed.data;
}
