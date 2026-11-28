import type { AdPlatform } from '../../types/http.js';
import type { AdsBillingClaim } from '../../types/preflight.js';
import { HttpTimeoutError, type HttpTransport } from '../http.js';
import type { MetricsFetchOutcome, MetricsFetchQuery } from '../metrics.js';
import type { ProviderAdapter, ProviderCommand, ProviderOutcome } from '../port.js';
import { instagramShortcode as instagramShortcodeOf, type ExistingPostCreative } from '../../domain/creative.js';
import { resolveMetaPromotion } from '../../domain/promotion.js';

export const META_GRAPH_API_BASE = 'https://graph.facebook.com/v21.0';

export interface MetaAdapterConfig {
  accessToken: string;
  adAccountId: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
}

function normAccountId(id: string): string {
  const trimmed = id.trim();
  return trimmed.startsWith('act_') ? trimmed : `act_${trimmed}`;
}

/**
 * Meta Marketing API v21.0 adapter behind `ProviderAdapter`.
 * Supports IMAGE and VIDEO creatives, full campaign -> adset -> adcreative -> ad launch,
 * budget updates, pause/resume, billing preflight, and Insights metrics pulls.
 */
export class MetaAdsAdapter implements ProviderAdapter {
  readonly name = 'meta';
  readonly configured = true;
  private readonly apiBase: string;
  private readonly timeoutMs: number;
  private readonly accountId: string;

  constructor(
    private readonly config: MetaAdapterConfig,
    private readonly http: HttpTransport
  ) {
    this.apiBase = (config.apiBaseUrl || META_GRAPH_API_BASE).replace(/\/+$/, '');
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.accountId = normAccountId(config.adAccountId);
  }

  async connectionState(_workspaceId: string, _platform?: AdPlatform) {
    const res = await this.get(`${this.accountId}?fields=id,account_status,currency`);
    if (res.kind === 'timeout') return { state: 'unavailable' as const, platform: 'meta' as const, message: 'Meta Graph API timed out' };
    const err = (res.body as { error?: { message?: string; code?: number; type?: string } } | null)?.error;
    if (res.status === 401 || res.status === 403 || err?.code === 190 || err?.type === 'OAuthException') {
      return {
        state: 'unauthorized' as const,
        platform: 'meta' as const,
        message: err?.message ? `Meta token unauthorized: ${err.message}` : 'Meta token unauthorized',
      };
    }
    if (res.status >= 400 || !res.body) return { state: 'unavailable' as const, platform: 'meta' as const, message: `Meta answered ${res.status}` };
    return { state: 'ready' as const, platform: 'meta' as const, accountId: this.accountId };
  }

  async permissionState(_workspaceId: string, _platform?: AdPlatform) {
    const res = await this.get('me/permissions');
    if (res.kind === 'timeout' || res.status >= 500) return { state: 'unavailable' as const, message: 'Meta permissions check unavailable' };
    const err = (res.body as { error?: { message?: string; code?: number; type?: string } } | null)?.error;
    if (res.status === 401 || res.status === 403 || res.status >= 400 || err?.code === 190 || err?.type === 'OAuthException') {
      return {
        state: 'unauthorized' as const,
        message: err?.message ? `Meta token unauthorized: ${err.message}` : 'Meta token unauthorized',
      };
    }
    const perms = Array.isArray((res.body as { data?: unknown[] } | null)?.data)
      ? ((res.body as { data: Array<{ permission?: string; status?: string }> }).data)
      : [];
    const granted = perms.filter((p) => p.status === 'granted').map((p) => p.permission ?? '');
    if (!granted.includes('ads_management')) {
      return { state: 'unauthorized' as const, actions: granted, message: 'Missing ads_management permission' };
    }
    return { state: 'ready' as const, actions: granted };
  }

  async billingClaim(_workspaceId: string, _platform?: AdPlatform): Promise<AdsBillingClaim> {
    const res = await this.get(`${this.accountId}?fields=id,account_status,funding_source_details`);
    if (res.kind === 'timeout' || res.status >= 500) return { kind: 'unavailable', reason: 'Meta billing check unavailable' };
    if (res.status === 401 || res.status === 403) return { kind: 'unavailable', reason: 'Meta token unauthorized' };
    const status = (res.body as { account_status?: number } | null)?.account_status;
    return {
      kind: 'verified',
      mode: 'billing_eligibility',
      eligible: status === 1,
      asOf: new Date().toISOString(),
      source: 'ads_domain',
    };
  }

  async mutate(command: ProviderCommand): Promise<ProviderOutcome> {
    if (command.verb === 'ads.pause_campaign' || command.verb === 'ads.resume_campaign') {
      if (!command.providerCampaignId) {
        return { kind: 'refused', code: 'missing_mapping', message: 'providerCampaignId is required to pause or resume' };
      }
      const status = command.verb === 'ads.pause_campaign' ? 'PAUSED' : 'ACTIVE';
      const res = await this.post(command.providerCampaignId, { status });
      if (res.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta campaign status update timed out' };
      if (res.status === 401 || res.status === 403) return { kind: 'refused', code: 'provider_unauthorized', message: 'Meta token unauthorized' };
      if (res.status >= 400) return { kind: 'refused', code: 'provider_refused', message: this.errMsg(res.body, res.status) };
      if (command.providerAdGroupId) {
        await this.post(command.providerAdGroupId, { status }).catch(() => undefined);
      }
      if (command.providerAdId) {
        await this.post(command.providerAdId, { status }).catch(() => undefined);
      }
      return {
        kind: 'success',
        mapping: {
          provider: 'meta',
          providerCampaignId: command.providerCampaignId,
          providerAdGroupId: command.providerAdGroupId,
          providerAdId: command.providerAdId,
          providerAccountId: this.accountId,
        },
      };
    }

    if (command.verb === 'ads.update_campaign') {
      const targetId = command.providerAdGroupId || command.providerCampaignId;
      if (!targetId) return { kind: 'refused', code: 'missing_mapping', message: 'No Meta ad set or campaign ID mapped' };
      const dailyBudget = typeof command.args.dailyBudget === 'number' ? command.args.dailyBudget : undefined;
      if (!dailyBudget || dailyBudget < 1) return { kind: 'refused', code: 'invalid_budget', message: 'Meta dailyBudget must be at least 1' };
      const res = await this.post(targetId, { daily_budget: Math.round(dailyBudget * 100) });
      if (res.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta budget update timed out' };
      if (res.status === 401 || res.status === 403) return { kind: 'refused', code: 'provider_unauthorized', message: 'Meta token unauthorized' };
      if (res.status >= 400) return { kind: 'refused', code: 'provider_refused', message: this.errMsg(res.body, res.status) };
      return {
        kind: 'success',
        mapping: {
          provider: 'meta',
          providerCampaignId: command.providerCampaignId ?? targetId,
          providerAdGroupId: command.providerAdGroupId,
          providerAdId: command.providerAdId,
          providerAccountId: this.accountId,
        },
      };
    }

    if (command.verb !== 'ads.create_campaign') {
      return { kind: 'refused', code: 'unsupported_verb', message: `Unsupported Meta verb ${command.verb}` };
    }

    const args = command.args;
    const accountRes = await this.get(`${this.accountId}?fields=id,account_status`);
    if (accountRes.kind === 'timeout') return { kind: 'refused', code: 'provider_unavailable', message: 'Meta account check timed out' };
    const accountErr = (accountRes.body as { error?: { code?: number; type?: string } } | null)?.error;
    if (
      accountRes.status === 401 ||
      accountRes.status === 403 ||
      accountErr?.code === 190 ||
      accountErr?.code === 200 ||
      accountErr?.type === 'OAuthException'
    ) {
      return { kind: 'refused', code: 'provider_unauthorized', message: this.errMsg(accountRes.body, accountRes.status) };
    }
    if ((accountRes.body as { account_status?: number } | null)?.account_status !== 1) {
      return { kind: 'refused', code: 'billing_not_ready', message: 'Meta ad account is not active or lacks a funding source' };
    }

    let pageId = args.providerProfileId;
    let pageName: string | undefined;
    if (!pageId) {
      const pagesRes = await this.get('me/accounts?fields=id,name&limit=1');
      if (pagesRes.kind === 'timeout') return { kind: 'refused', code: 'provider_unavailable', message: 'Meta pages check timed out' };
      if (pagesRes.status >= 400) {
        return { kind: 'refused', code: 'provider_unauthorized', message: this.errMsg(pagesRes.body, pagesRes.status) };
      }
      const pages = (pagesRes.body as { data?: Array<{ id?: string; name?: string }> } | null)?.data ?? [];
      pageId = pages[0]?.id;
      pageName = pages[0]?.name;
    }
    if (!pageId) {
      return { kind: 'refused', code: 'missing_page', message: 'No Facebook Page found for this Meta connection' };
    }

    const creative = args.creative;
    const landingPageUrl = args.landingPageUrl;
    const copy = creative && creative.type !== 'EXISTING_POST' ? creative : undefined;
    const promotion = resolveMetaPromotion({
      creative,
      objective: args.objective,
      optimizationGoal: args.optimizationGoal,
      billingEvent: args.billingEvent,
      conversionSignalVerified: (args as { conversionSignalVerified?: boolean }).conversionSignalVerified,
    });
    if (!promotion.ok) return { kind: 'refused', code: 'unsupported_promotion', message: promotion.message };
    const plan = promotion.plan;

    // Existing asset: find and check it BEFORE any campaign exists, so an ineligible post never
    // leaves a half-built campaign behind.
    let existingSource: { kind: 'instagram'; igUserId: string; mediaId: string } | { kind: 'facebook'; postId: string } | undefined;
    if (creative?.type === 'EXISTING_POST') {
      const resolved = await this.resolveExistingPost(pageId, creative);
      if (resolved.kind === 'refused') return resolved;
      existingSource = resolved.source;
    }
    let imageHash: string | undefined;
    let fallbackPictureUrl: string | undefined;
    let videoId: string | undefined;

    const mediaUrl =
      copy && 'mediaUrl' in copy && typeof (creative as { mediaUrl?: unknown }).mediaUrl === 'string'
        ? (copy as { mediaUrl: string }).mediaUrl
        : undefined;
    const isVideo =
      (copy as { type?: string } | undefined)?.type === 'VIDEO' ||
      Boolean(mediaUrl && (mediaUrl.toLowerCase().endsWith('.mp4') || mediaUrl.toLowerCase().endsWith('.mov')));

    if (mediaUrl) {
      if (isVideo) {
        const vidRes = await this.post(`${this.accountId}/advideos`, { file_url: mediaUrl, name: args.name });
        if (vidRes.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta video upload timed out' };
        if (vidRes.status >= 400 || !(vidRes.body as { id?: string } | null)?.id) {
          return { kind: 'refused', code: 'media_upload_failed', message: this.errMsg(vidRes.body, vidRes.status) };
        }
        videoId = (vidRes.body as { id: string }).id;
      } else {
        const imgRes = await this.post(`${this.accountId}/adimages`, { url: mediaUrl });
        if (imgRes.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta image upload timed out' };
        if (imgRes.status === 401) {
          return { kind: 'refused', code: 'provider_unauthorized', message: this.errMsg(imgRes.body, imgRes.status) };
        }
        const imagesObj = (imgRes.body as { images?: Record<string, { hash?: string }> } | null)?.images;
        imageHash = imagesObj ? Object.values(imagesObj)[0]?.hash : undefined;
        if (imgRes.status >= 400 || !imageHash) {
          // Meta App Development Mode accounts often return (#3) capability error on /adimages
          // while permitting external HTTPS `picture` directly inside object_story_spec.link_data.
          fallbackPictureUrl = mediaUrl;
        }
      }
    }

    const extendedArgs = args as typeof args & {
      lifetimeBudget?: number;
      approvalToken?: string;
      conversionSignalVerified?: boolean;
    };
    const hasDailyBudget = typeof args.dailyBudget === 'number' && args.dailyBudget > 0;
    const hasLifetimeBudget =
      typeof extendedArgs.lifetimeBudget === 'number' && extendedArgs.lifetimeBudget > 0;
    if (!hasDailyBudget && !hasLifetimeBudget) {
      return {
        kind: 'refused',
        code: 'missing_budget',
        message: 'dailyBudget or lifetimeBudget is required for Meta campaign launch; no default budget is applied.',
      };
    }

    const countries = (args.targeting?.geolocations ?? [])
      .map((g) => g.trim().toUpperCase())
      .filter((g) => /^[A-Z]{2}$/.test(g));
    if (countries.length === 0) {
      return {
        kind: 'refused',
        code: 'missing_targeting',
        message: 'targeting.geolocations with at least one ISO-2 country code is required for Meta campaign launch; no default geo targeting is applied.',
      };
    }

    const launchStatus =
      process.env.AUTO_ACTIVATE_ON_LAUNCH === 'true' && Boolean(extendedArgs.approvalToken)
        ? 'ACTIVE'
        : 'PAUSED';

    const campRes = await this.post(`${this.accountId}/campaigns`, {
      name: args.name,
      objective: plan.objective,
      status: launchStatus,
      special_ad_categories: [],
      is_adset_budget_sharing_enabled: false,
    });
    if (campRes.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta campaign create timed out' };
    const campaignId = (campRes.body as { id?: string } | null)?.id;
    if (campRes.status >= 400 || !campaignId) {
      return { kind: 'refused', code: 'provider_refused', message: this.errMsg(campRes.body, campRes.status) };
    }

    const bidStrategy = args.bidStrategy ?? 'LOWEST_COST_WITHOUT_CAP';
    const budgetFields = hasLifetimeBudget
      ? {
          lifetime_budget: Math.round((extendedArgs.lifetimeBudget as number) * 100),
          ...(args.schedule?.endTime ? { end_time: args.schedule.endTime } : {}),
        }
      : {
          daily_budget: Math.round((args.dailyBudget as number) * 100),
        };

    const rawTargeting = (args.targeting ?? {}) as Record<string, unknown>;
    const rawInterests = Array.isArray(rawTargeting.interests)
      ? rawTargeting.interests
          .filter((i): i is string => typeof i === 'string' && i.trim().length > 0)
          .slice(0, 5)
      : [];
    const resolvedInterests: Array<{ id: string; name: string }> = [];
    for (const term of rawInterests) {
      const searchRes = await this.get(`search?type=adinterest&q=${encodeURIComponent(term.trim())}&limit=1`).catch(() => null);
      if (searchRes && searchRes.kind === 'response' && searchRes.status < 400) {
        const hit = (searchRes.body as { data?: Array<{ id?: string; name?: string }> } | null)?.data?.[0];
        if (hit?.id && hit?.name && !resolvedInterests.some((r) => r.id === hit.id)) {
          resolvedInterests.push({ id: String(hit.id), name: String(hit.name) });
        }
      }
    }
    const ageMin = typeof rawTargeting.ageMin === 'number' && rawTargeting.ageMin >= 18 && rawTargeting.ageMin <= 65 ? Math.round(rawTargeting.ageMin) : undefined;
    const ageMax = typeof rawTargeting.ageMax === 'number' && rawTargeting.ageMax >= 18 && rawTargeting.ageMax <= 65 ? Math.round(rawTargeting.ageMax) : undefined;
    const baseTargeting = { geo_locations: { countries }, ...(plan.placements ?? {}) };
    const enrichedTargeting =
      resolvedInterests.length > 0 || ageMin !== undefined || ageMax !== undefined
        ? {
            ...baseTargeting,
            ...(ageMin !== undefined ? { age_min: ageMin } : {}),
            ...(ageMax !== undefined && (ageMin === undefined || ageMax >= ageMin) ? { age_max: ageMax } : {}),
            ...(resolvedInterests.length > 0 ? { flexible_spec: [{ interests: resolvedInterests }] } : {}),
          }
        : baseTargeting;

    const baseAdSetPayload = {
      name: `${args.name} Ad Set`,
      campaign_id: campaignId,
      ...budgetFields,
      billing_event: plan.billingEvent,
      optimization_goal: plan.optimizationGoal,
      ...(plan.destinationType ? { destination_type: plan.destinationType } : {}),
      bid_strategy: bidStrategy,
      ...(bidStrategy !== 'LOWEST_COST_WITHOUT_CAP' && typeof args.bidAmount === 'number' && args.bidAmount > 0
        ? { bid_amount: Math.round(args.bidAmount * 100) }
        : {}),
      ...(pageName ? { dsa_beneficiary: pageName, dsa_payor: pageName } : {}),
      status: launchStatus,
    };

    let adSetRes = await this.post(`${this.accountId}/adsets`, {
      ...baseAdSetPayload,
      targeting: enrichedTargeting,
    });
    if (adSetRes.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta ad set create timed out' };
    if (adSetRes.status >= 400 && enrichedTargeting !== baseTargeting) {
      // Graceful fallback to verified geo_locations targeting if an account rejects flexible_spec / age bounds.
      adSetRes = await this.post(`${this.accountId}/adsets`, {
        ...baseAdSetPayload,
        targeting: baseTargeting,
      });
      if (adSetRes.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta ad set create timed out' };
    }
    const adSetId = (adSetRes.body as { id?: string } | null)?.id;
    if (adSetRes.status >= 400 || !adSetId) {
      await this.cleanupCampaign(campaignId);
      return { kind: 'refused', code: 'provider_refused', message: this.errMsg(adSetRes.body, adSetRes.status) };
    }

    const ctaType = args.ctaType ?? 'LEARN_MORE';
    const storySpec = videoId
      ? {
          page_id: pageId,
          video_data: {
            video_id: videoId,
            title: copy?.headline ?? args.name,
            message: copy?.body ?? copy?.headline ?? args.name,
            call_to_action: { type: ctaType, value: { link: landingPageUrl } },
          },
        }
      : {
          page_id: pageId,
          link_data: {
            link: landingPageUrl,
            name: copy?.headline ?? args.name,
            message: copy?.body ?? copy?.headline ?? args.name,
            ...(imageHash ? { image_hash: imageHash } : fallbackPictureUrl ? { picture: fallbackPictureUrl } : {}),
            call_to_action: { type: ctaType, value: { link: landingPageUrl } },
          },
        };

    // Existing asset: Meta boosts the original post. Nothing is uploaded or published.
    const creativeBody: Record<string, unknown> =
      existingSource?.kind === 'instagram'
        ? {
            name: `${args.name} Creative`,
            object_id: pageId,
            instagram_user_id: existingSource.igUserId,
            source_instagram_media_id: existingSource.mediaId,
          }
        : existingSource?.kind === 'facebook'
          ? { name: `${args.name} Creative`, object_story_id: existingSource.postId }
          : { name: `${args.name} Creative`, object_story_spec: storySpec };
    const crRes = await this.post(`${this.accountId}/adcreatives`, creativeBody);
    if (crRes.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta ad creative create timed out' };
    const creativeId = (crRes.body as { id?: string } | null)?.id;
    if (crRes.status >= 400 || !creativeId) {
      await this.cleanupCampaign(campaignId);
      return { kind: 'refused', code: 'provider_refused', message: this.errMsg(crRes.body, crRes.status) };
    }

    const adRes = await this.post(`${this.accountId}/ads`, {
      name: `${args.name} Ad`,
      adset_id: adSetId,
      creative: { creative_id: creativeId },
      status: launchStatus,
    });
    if (adRes.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta ad create timed out' };
    const adId = (adRes.body as { id?: string } | null)?.id;
    if (adRes.status >= 400 || !adId) {
      await this.cleanupCampaign(campaignId);
      return { kind: 'refused', code: 'provider_refused', message: this.errMsg(adRes.body, adRes.status) };
    }

    return {
      kind: 'success',
      mapping: {
        provider: 'meta',
        providerCampaignId: campaignId,
        providerAdGroupId: adSetId,
        providerAdId: adId,
        providerAccountId: this.accountId,
        launchKind: 'deliverable_ad',
        deliverableAd: true,
        clickUrlPushed: plan.pushesLandingUrl,
      },
    };
  }

  /**
   * Find the operator's own published post and check Meta will boost it. Instagram: the IG
   * professional account linked to the Page (or ad account), then the media by id or by the
   * shortcode of the link they pasted, then boost_eligibility_info. Facebook: the post must
   * belong to the Page this connection advertises as.
   */
  private async resolveExistingPost(
    pageId: string,
    creative: ExistingPostCreative
  ): Promise<
    | { kind: 'ok'; source: { kind: 'instagram'; igUserId: string; mediaId: string } | { kind: 'facebook'; postId: string } }
    | { kind: 'refused'; code: string; message: string }
  > {
    const unavailable = (what: string) => ({ kind: 'refused' as const, code: 'provider_unavailable', message: `Meta ${what} timed out` });
    if (creative.network === 'facebook') {
      const postId = creative.postId as string;
      if (!postId.startsWith(`${pageId}_`)) {
        return { kind: 'refused', code: 'post_not_owned', message: 'That Facebook post is not on the Page this Meta connection advertises as' };
      }
      return { kind: 'ok', source: { kind: 'facebook', postId } };
    }

    let igUserId = creative.instagramUserId;
    if (!igUserId) {
      const pageRes = await this.get(`${encodeURIComponent(pageId)}?fields=instagram_business_account`);
      if (pageRes.kind === 'timeout') return unavailable('Instagram account lookup');
      igUserId = (pageRes.body as { instagram_business_account?: { id?: string } } | null)?.instagram_business_account?.id;
    }
    if (!igUserId) {
      const accRes = await this.get(`${this.accountId}/connected_instagram_accounts?fields=id,username`);
      if (accRes.kind === 'timeout') return unavailable('Instagram account lookup');
      igUserId = (accRes.body as { data?: Array<{ id?: string }> } | null)?.data?.[0]?.id;
    }
    if (!igUserId) {
      return {
        kind: 'refused',
        code: 'missing_instagram_account',
        message: 'No Instagram professional account is linked to this Facebook Page or ad account. Link it in Meta Business Suite, then retry.',
      };
    }

    let mediaId = creative.mediaId;
    if (!mediaId && creative.shortcode) {
      let after: string | undefined;
      for (let page = 0; page < 4 && !mediaId; page += 1) {
        const listRes = await this.get(
          `${encodeURIComponent(igUserId)}/media?fields=id,permalink,media_product_type&limit=50${after ? `&after=${encodeURIComponent(after)}` : ''}`
        );
        if (listRes.kind === 'timeout') return unavailable('Instagram media lookup');
        if (listRes.status >= 400) {
          return { kind: 'refused', code: 'provider_unauthorized', message: `Could not list your Instagram posts (needs instagram_basic): ${this.errMsg(listRes.body, listRes.status)}` };
        }
        const body = listRes.body as { data?: Array<{ id?: string; permalink?: string }>; paging?: { cursors?: { after?: string }; next?: string } } | null;
        mediaId = body?.data?.find((m) => instagramShortcodeOf(m.permalink) === creative.shortcode)?.id;
        after = body?.paging?.next ? body.paging.cursors?.after : undefined;
        if (!after) break;
      }
      if (!mediaId) {
        return { kind: 'refused', code: 'post_not_found', message: 'That post is not among the latest 200 posts of the linked Instagram account' };
      }
    }
    if (!mediaId) return { kind: 'refused', code: 'post_not_found', message: 'No Instagram media id or link was given' };

    const mediaRes = await this.get(`${encodeURIComponent(mediaId)}?fields=id,media_product_type,boost_eligibility_info`);
    if (mediaRes.kind === 'timeout') return unavailable('Instagram media check');
    if (mediaRes.status >= 400) {
      return { kind: 'refused', code: 'post_not_accessible', message: this.errMsg(mediaRes.body, mediaRes.status) };
    }
    const media = mediaRes.body as {
      media_product_type?: string;
      boost_eligibility_info?: { eligible_to_boost?: boolean; boost_ineligible_reason?: string };
    } | null;
    if (creative.format === 'reel' && media?.media_product_type && media.media_product_type !== 'REELS') {
      return { kind: 'refused', code: 'not_a_reel', message: `That Instagram post is a ${media.media_product_type}, not a Reel` };
    }
    if (media?.boost_eligibility_info?.eligible_to_boost === false) {
      const reason = media.boost_eligibility_info.boost_ineligible_reason;
      return {
        kind: 'refused',
        code: 'post_not_boostable',
        message: `Meta will not boost this post${reason ? `: ${reason}` : ''} (common causes: copyrighted music, a GIF/filter, over 90 s, or shared to Facebook)`,
      };
    }
    return { kind: 'ok', source: { kind: 'instagram', igUserId, mediaId } };
  }

  async fetchCampaignMetrics(query: MetricsFetchQuery): Promise<MetricsFetchOutcome> {
    const campaignId = query.providerCampaignId;
    if (!campaignId) return { kind: 'refused', code: 'missing_mapping', message: 'providerCampaignId required' };
    const res = await this.get(
      `${encodeURIComponent(campaignId)}/insights?fields=impressions,clicks,spend,reach,actions,video_play_actions,date_start,date_stop&time_increment=1&date_preset=last_14d`
    );
    if (res.kind === 'timeout') return { kind: 'refused', code: 'provider_unavailable', message: 'Meta insights timed out' };
    if (res.status === 401 || res.status === 403) return { kind: 'refused', code: 'provider_unauthorized', message: 'Meta token unauthorized' };
    if (res.status >= 400) return { kind: 'refused', code: 'provider_unavailable', message: this.errMsg(res.body, res.status) };
    // Insights amounts are in the ad account's currency (e.g. GBP), never assume USD.
    const currency = await this.accountCurrency();
    if (!currency) return { kind: 'refused', code: 'provider_unavailable', message: 'Meta ad account currency unavailable' };

    const rows = Array.isArray((res.body as { data?: unknown[] } | null)?.data)
      ? ((res.body as { data: Array<Record<string, unknown>> }).data)
      : [];
    if (rows.length === 0) {
      // Meta Insights returns `data: []` when a live or paused campaign has 0 impressions in the queried window.
      // Emit a verified 0-metric observation so ClickHouse and the Analytics Bot see an audited 0 sample rather than missing metrics.
      return {
        kind: 'ok',
        observations: [
          {
            version: 1,
            platform: 'meta',
            accountId: this.accountId,
            campaignId,
            granularity: query.granularity,
            periodStart: query.periodStart,
            periodEnd: query.periodEnd,
            metrics: {
              impressions: 0,
              clicks: 0,
              spend: 0,
              conversions: 0,
            },
            currency,
            fetchedAt: query.fetchedAt,
            timezone: query.timezone,
            revision: 0,
          },
        ],
        quarantined: [],
        pages: 1,
      };
    }
    return {
      kind: 'ok',
      observations: rows.map((r) => {
        const actions = Array.isArray(r.actions) ? (r.actions as Array<{ value?: string }>) : [];
        const conversions = actions.reduce((acc, a) => acc + (Number(a.value ?? 0) || 0), 0);
        const periodStart = typeof r.date_start === 'string' ? `${r.date_start}T00:00:00.000Z` : query.periodStart;
        const periodEnd = typeof r.date_stop === 'string' ? `${r.date_stop}T23:59:59.999Z` : query.periodEnd;
        return {
          version: 1,
          platform: 'meta',
          accountId: this.accountId,
          campaignId,
          granularity: query.granularity,
          periodStart,
          periodEnd,
          metrics: {
            impressions: Number(r.impressions ?? 0) || 0,
            clicks: Number(r.clicks ?? 0) || 0,
            spend: Number(r.spend ?? 0) || 0,
            conversions,
            ...(r.reach !== undefined ? { reach: Number(r.reach) || 0 } : {}),
            ...(Array.isArray(r.video_play_actions)
              ? {
                  // Plays of the boosted video/Reel (action_type video_view).
                  videoViews: Math.round(
                    (r.video_play_actions as Array<{ action_type?: string; value?: string }>)
                      .filter((a) => a.action_type === undefined || a.action_type === 'video_view')
                      .reduce((acc, a) => acc + (Number(a.value ?? 0) || 0), 0)
                  ),
                }
              : {}),
          },
          currency,
          fetchedAt: query.fetchedAt,
          timezone: query.timezone,
          revision: 0,
        };
      }),
      quarantined: [],
      pages: 1,
    };
  }

  private currencyCache: string | undefined;

  private async accountCurrency(): Promise<string | undefined> {
    if (this.currencyCache) return this.currencyCache;
    const res = await this.get(`${this.accountId}?fields=currency`);
    const raw = res.kind === 'response' && res.status < 400 ? (res.body as { currency?: unknown } | null)?.currency : undefined;
    if (typeof raw === 'string' && /^[A-Za-z]{3}$/.test(raw)) this.currencyCache = raw.toUpperCase();
    return this.currencyCache;
  }

  private async get(path: string): Promise<{ kind: 'response'; status: number; body: unknown } | { kind: 'timeout'; status: 0; body: null }> {
    try {
      const res = await this.http.request({
        method: 'GET',
        url: `${this.apiBase}/${path.replace(/^\/+/, '')}`,
        headers: {
          authorization: `Bearer ${this.config.accessToken}`,
          accept: 'application/json',
        },
        timeoutMs: this.timeoutMs,
      });
      return { kind: 'response', status: res.status, body: this.parseJson(res.bodyText) };
    } catch (err) {
      if (err instanceof HttpTimeoutError) return { kind: 'timeout', status: 0, body: null };
      throw err;
    }
  }

  private async post(path: string, body: Record<string, unknown>): Promise<{ kind: 'response'; status: number; body: unknown } | { kind: 'timeout'; status: 0; body: null }> {
    try {
      const res = await this.http.request({
        method: 'POST',
        url: `${this.apiBase}/${path.replace(/^\/+/, '')}`,
        headers: {
          authorization: `Bearer ${this.config.accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        timeoutMs: this.timeoutMs,
      });
      return { kind: 'response', status: res.status, body: this.parseJson(res.bodyText) };
    } catch (err) {
      if (err instanceof HttpTimeoutError) return { kind: 'timeout', status: 0, body: null };
      throw err;
    }
  }

  private parseJson(raw: unknown): unknown {
    if (typeof raw !== 'string') return raw ?? null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  private async cleanupCampaign(campaignId: string): Promise<void> {
    try {
      const res = await this.post(campaignId, { status: 'DELETED' });
      if (res.kind !== 'response' || res.status >= 400) {
        await this.post(campaignId, { status: 'PAUSED' });
      }
    } catch {
      // Best-effort rollback: never mask the primary Meta refusal.
    }
  }

  private errMsg(body: unknown, status: number): string {
    const err = (
      body as {
        error?: {
          message?: string;
          error_user_title?: string;
          error_user_msg?: string;
          error_subcode?: number;
        };
      } | null
    )?.error;
    if (!err) return `Meta Graph API answered ${status}`;
    const parts = [err.message, err.error_user_title, err.error_user_msg]
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
    const base = parts.join(' — ') || `Meta Graph API answered ${status}`;
    return err.error_subcode ? `${base} (subcode ${err.error_subcode})` : base;
  }
}
