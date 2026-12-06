import type { AdPlatform } from '../../types/http.js';
import type { AdsBillingClaim } from '../../types/preflight.js';
import { HttpTimeoutError, type HttpTransport } from '../http.js';
import type { MetricsFetchOutcome, MetricsFetchQuery } from '../metrics.js';
import type { PlatformMinimumsOutcome, ProviderAdapter, ProviderCommand, ProviderOutcome, TargetingResolution } from '../port.js';
import { META_LANGUAGE_NAMES, type AdsTargeting } from '../../domain/targeting.js';
import { resolveMetaObjective } from '../../domain/objectives.js';

/**
 * Marketing API v21.0 expired on 9 Sep 2025 and v24.0 on 10 Nov 2026; Meta refuses ads calls on an
 * expired version. v26.0 (released 29 Jul 2026) has no expiry date yet. Source:
 * https://developers.facebook.com/documentation/ads-commerce/marketing-api/marketing-api-changelog/versions
 */
export const META_GRAPH_API_BASE = 'https://graph.facebook.com/v26.0';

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
 * Meta Marketing API v26.0 adapter behind `ProviderAdapter`.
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

  /**
   * Read-only. Builds the exact ad set targeting a create sends: every requested country, interest,
   * language and age bound must map onto Meta, or the whole request is refused. Nothing is dropped.
   */
  async resolveTargeting(_workspaceId: string, targeting: AdsTargeting | undefined): Promise<TargetingResolution> {
    const t = targeting ?? {};
    const countries = (t.geolocations ?? []).map((g) => g.trim().toUpperCase());
    if (countries.length === 0 || countries.some((c) => !/^[A-Z]{2}$/.test(c))) {
      return {
        ok: false,
        code: 'missing_targeting',
        message: 'targeting.geolocations with ISO-2 country codes is required for Meta; no default geo targeting is applied.',
      };
    }
    const out: Record<string, unknown> = {
      geo_locations: { countries },
      // Meta Graph API v22+/v26 requires an explicit Advantage+ audience flag on ad set targeting.
      targeting_automation: { advantage_audience: 0 },
    };
    if (t.ageMin !== undefined) out.age_min = t.ageMin;
    if (t.ageMax !== undefined) out.age_max = t.ageMax;
    if (t.gender) out.genders = [t.gender === 'MALE' ? 1 : 2];
    const interests: Array<{ id: string; name: string }> = [];
    for (const term of t.interests ?? []) {
      const q = term.trim();
      const res = await this.get(`search?type=adinterest&q=${encodeURIComponent(q)}&limit=5`);
      if (res.kind === 'timeout') return { ok: false, code: 'provider_unavailable', message: 'Meta interest search timed out' };
      if (res.status >= 400) return { ok: false, code: 'provider_unavailable', message: this.errMsg(res.body, res.status) };
      const hits = ((res.body as { data?: Array<{ id?: unknown; name?: unknown }> } | null)?.data ?? []).filter(
        (h): h is { id: string | number; name: string } => (typeof h.id === 'string' || typeof h.id === 'number') && typeof h.name === 'string'
      );
      const hit = hits.find((h) => h.name.toLowerCase() === q.toLowerCase()) ?? hits[0];
      if (!hit) {
        return {
          ok: false,
          code: 'targeting_unresolved',
          message: `Meta has no interest matching "${q}". Use a Meta interest name or remove it; Ads never drops approved targeting.`,
        };
      }
      if (!interests.some((i) => i.id === String(hit.id))) interests.push({ id: String(hit.id), name: hit.name });
    }
    if (interests.length > 0) out.flexible_spec = [{ interests }];
    const locales: number[] = [];
    for (const code of t.languages ?? []) {
      const name = META_LANGUAGE_NAMES[code];
      const res = await this.get(`search?type=adlocale&q=${encodeURIComponent(name)}&limit=25`);
      if (res.kind === 'timeout') return { ok: false, code: 'provider_unavailable', message: 'Meta locale search timed out' };
      if (res.status >= 400) return { ok: false, code: 'provider_unavailable', message: this.errMsg(res.body, res.status) };
      const keys = ((res.body as { data?: Array<{ key?: unknown; name?: unknown }> } | null)?.data ?? [])
        .filter((h) => typeof h.key === 'number' && typeof h.name === 'string' && (h.name as string).toLowerCase().startsWith(name.toLowerCase()))
        .map((h) => h.key as number);
      if (keys.length === 0) {
        return { ok: false, code: 'targeting_unresolved', message: `Meta has no locale for language ${code} (${name}).` };
      }
      for (const k of keys) if (!locales.includes(k)) locales.push(k);
    }
    if (locales.length > 0) out.locales = locales;
    return { ok: true, providerTargeting: out };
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

  /** Meta's own `GET /{ad-account-id}/minimum_budgets` for this account (amounts in minor units of the account currency). */
  async platformMinimums(_workspaceId: string, _platform?: AdPlatform): Promise<PlatformMinimumsOutcome> {
    const endpoint = `${this.accountId}/minimum_budgets`;
    const res = await this.get(endpoint);
    if (res.kind === 'timeout') return { ok: false, platform: 'meta', code: 'timeout', message: 'Meta minimum_budgets timed out' };
    if (res.status >= 400) return { ok: false, platform: 'meta', code: `http_${res.status}`, message: this.errMsg(res.body, res.status) };
    const rows = Array.isArray((res.body as { data?: unknown } | null)?.data)
      ? ((res.body as { data: Array<Record<string, unknown>> }).data)
      : [];
    if (rows.length === 0) return { ok: false, platform: 'meta', code: 'empty', message: 'Meta returned no minimum_budgets row for this account' };
    const accountCurr = rows.length > 1 || typeof rows[0]?.currency !== 'string' ? await this.accountCurrency() : undefined;
    const row = (accountCurr ? rows.find((r) => typeof r.currency === 'string' && r.currency.toUpperCase() === accountCurr) : undefined) ?? rows[0];
    if (!row) return { ok: false, platform: 'meta', code: 'empty', message: 'Meta returned no minimum_budgets row for this account' };
    const currency = (typeof row.currency === 'string' ? row.currency : accountCurr)?.toUpperCase();
    if (!currency) return { ok: false, platform: 'meta', code: 'currency_unknown', message: 'Meta did not report the account currency' };
    const fields: Record<string, number> = {};
    for (const [k, v] of Object.entries(row)) {
      if (!k.startsWith('min_daily_budget')) continue;
      const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
      if (Number.isFinite(n) && n >= 0) fields[k] = Math.round(n) / 100;
    }
    if (Object.keys(fields).length === 0) return { ok: false, platform: 'meta', code: 'empty', message: 'Meta returned no min_daily_budget fields' };
    return { ok: true, platform: 'meta', currency, source: 'platform_api', endpoint: `GET /${endpoint}`, asOf: new Date().toISOString(), unit: `${currency} major units per ad set per day (Meta reports minor units; divided by 100)`, fields };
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
      const explicitLifetime =
        typeof (command.args as { lifetimeBudget?: unknown }).lifetimeBudget === 'number'
          ? (command.args as { lifetimeBudget: number }).lifetimeBudget
          : undefined;
      if ((!dailyBudget || dailyBudget <= 0) && (!explicitLifetime || explicitLifetime <= 0)) {
        return { kind: 'refused', code: 'invalid_budget', message: 'Meta dailyBudget or lifetimeBudget must be positive' };
      }
      const expectedCurrency = (command.currency ?? command.args.currency)?.toUpperCase();
      if (expectedCurrency) {
        const accountCurr = await this.accountCurrency();
        if (!accountCurr) return { kind: 'refused', code: 'provider_unavailable', message: 'Could not read Meta ad account currency' };
        if (accountCurr !== expectedCurrency) {
          return {
            kind: 'refused',
            code: 'currency_mismatch',
            message: `Meta ad account ${this.accountId} currency (${accountCurr}) does not match campaign currency (${expectedCurrency})`,
          };
        }
      }

      // Inspect adset budget mode so we never send daily_budget to a lifetime_budget ad set.
      const inspectRes = await this.get(`${targetId}?fields=lifetime_budget,daily_budget,end_time`);
      const inspectBody = (inspectRes.body ?? {}) as { lifetime_budget?: string | number; daily_budget?: string | number; end_time?: string };
      const isLifetimeAdSet = Number(inspectBody.lifetime_budget ?? 0) > 0;
      let updatePayload: Record<string, unknown>;
      if (isLifetimeAdSet) {
        let nextLifetime = explicitLifetime;
        if (!nextLifetime && dailyBudget && inspectBody.end_time) {
          const endMs = Date.parse(inspectBody.end_time);
          const remainingDays = Number.isFinite(endMs) ? Math.max(1, Math.ceil((endMs - Date.now()) / 86_400_000)) : 1;
          const spentRes = await this.get(`${targetId}/insights?fields=spend&date_preset=maximum`);
          const spentRows = ((spentRes.body as { data?: Array<{ spend?: string }> })?.data ?? []);
          const alreadySpent = spentRows.reduce((s, r) => s + (Number(r.spend ?? 0) || 0), 0);
          nextLifetime = alreadySpent + dailyBudget * remainingDays;
        }
        if (!nextLifetime || nextLifetime <= 0) {
          return {
            kind: 'refused',
            code: 'invalid_budget',
            message: 'Meta ad set uses lifetime_budget; pass lifetimeBudget or ensure end_time is present',
          };
        }
        updatePayload = { lifetime_budget: Math.round(nextLifetime * 100) };
      } else {
        if (!dailyBudget || dailyBudget <= 0) {
          return { kind: 'refused', code: 'invalid_budget', message: 'Meta daily_budget ad set requires dailyBudget' };
        }
        updatePayload = { daily_budget: Math.round(dailyBudget * 100) };
      }

      const res = await this.post(targetId, updatePayload);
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
    const accountRes = await this.get(`${this.accountId}?fields=id,account_status,currency`);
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
    const rawCurrency = (accountRes.body as { currency?: unknown } | null)?.currency;
    if (typeof rawCurrency !== 'string' || !/^[A-Za-z]{3}$/.test(rawCurrency)) {
      return { kind: 'refused', code: 'provider_unavailable', message: 'Could not read Meta ad account currency' };
    }
    const accountCurr = rawCurrency.toUpperCase();
    this.currencyCache = accountCurr;
    const campaignCurr = (args.currency ?? command.currency)?.toUpperCase();
    if (!campaignCurr) {
      return { kind: 'refused', code: 'invalid_currency', message: 'Campaign currency is required for Meta campaign creation' };
    }
    if (accountCurr !== campaignCurr) {
      return {
        kind: 'refused',
        code: 'currency_mismatch',
        message: `Meta ad account ${this.accountId} currency (${accountCurr}) does not match campaign currency (${campaignCurr})`,
      };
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

    // Resolve targeting before any write, so an unmappable request never leaves provider objects behind.
    const resolvedTargeting = await this.resolveTargeting(command.workspaceId, args.targeting);
    if (!resolvedTargeting.ok) {
      return { kind: 'refused', code: resolvedTargeting.code, message: resolvedTargeting.message };
    }

    const creative = args.creative;
    const landingPageUrl = args.landingPageUrl;
    let imageHash: string | undefined;
    let fallbackPictureUrl: string | undefined;
    let videoId: string | undefined;

    const mediaUrl =
      creative && 'mediaUrl' in creative && typeof (creative as { mediaUrl?: unknown }).mediaUrl === 'string'
        ? (creative as { mediaUrl: string }).mediaUrl
        : undefined;
    const isVideo =
      (creative as { type?: string } | undefined)?.type === 'VIDEO' ||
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

    // G1: always create PAUSED with lifetime_budget + end_time. Activation only via ads.resume_campaign.
    const launchStatus = 'PAUSED' as const;
    if (!hasLifetimeBudget || !args.schedule?.endTime) {
      return {
        kind: 'refused',
        code: 'missing_spend_cap',
        message: 'lifetimeBudget (spend cap) and schedule.endTime are required; Ads never creates an uncapped or open-ended Meta campaign.',
      };
    }

    const campRes = await this.post(`${this.accountId}/campaigns`, {
      name: args.name,
      objective: resolveMetaObjective({
        objective: args.objective,
        conversionSignalVerified: extendedArgs.conversionSignalVerified,
      }),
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
    const budgetFields = {
      lifetime_budget: Math.round((extendedArgs.lifetimeBudget as number) * 100),
      ...(args.schedule?.startTime ? { start_time: args.schedule.startTime } : {}),
      end_time: args.schedule.endTime,
    };

    const baseAdSetPayload = {
      name: `${args.name} Ad Set`,
      campaign_id: campaignId,
      ...budgetFields,
      billing_event: args.billingEvent ?? 'IMPRESSIONS',
      optimization_goal: args.optimizationGoal ?? 'LINK_CLICKS',
      bid_strategy: bidStrategy,
      ...(bidStrategy !== 'LOWEST_COST_WITHOUT_CAP' && typeof args.bidAmount === 'number' && args.bidAmount > 0
        ? { bid_amount: Math.round(args.bidAmount * 100) }
        : {}),
      ...(pageName ? { dsa_beneficiary: pageName, dsa_payor: pageName } : {}),
      status: launchStatus,
    };

    const adSetRes = await this.post(`${this.accountId}/adsets`, {
      ...baseAdSetPayload,
      targeting: resolvedTargeting.providerTargeting,
    });
    if (adSetRes.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta ad set create timed out' };
    const adSetId = (adSetRes.body as { id?: string } | null)?.id;
    if (adSetRes.status >= 400 || !adSetId) {
      await this.cleanupCampaign(campaignId);
      return { kind: 'refused', code: 'provider_refused', message: this.errMsg(adSetRes.body, adSetRes.status) };
    }

    const ctaType = args.ctaType ?? 'LEARN_MORE';
    const isInstagramDestination = (() => {
      if (!landingPageUrl) return false;
      try {
        const host = new URL(landingPageUrl).hostname.toLowerCase();
        return host === 'instagram.com' || host.endsWith('.instagram.com');
      } catch {
        return false;
      }
    })();
    const makeStorySpec = (includeCta: boolean) =>
      videoId
        ? {
            page_id: pageId,
            video_data: {
              video_id: videoId,
              title: creative?.headline ?? args.name,
              message: creative?.body ?? creative?.headline ?? args.name,
              ...(includeCta ? { call_to_action: { type: ctaType, value: { link: landingPageUrl } } } : {}),
            },
          }
        : {
            page_id: pageId,
            link_data: {
              link: landingPageUrl,
              name: creative?.headline ?? args.name,
              message: creative?.body ?? creative?.headline ?? args.name,
              ...(imageHash ? { image_hash: imageHash } : fallbackPictureUrl ? { picture: fallbackPictureUrl } : {}),
              ...(includeCta && !isInstagramDestination
                ? { call_to_action: { type: ctaType, value: { link: landingPageUrl } } }
                : {}),
            },
          };

    let crRes = await this.post(`${this.accountId}/adcreatives`, {
      name: `${args.name} Creative`,
      object_story_spec: makeStorySpec(true),
    });
    if (crRes.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta ad creative create timed out' };
    const crSubcode = (crRes.body as { error?: { error_subcode?: number } } | null)?.error?.error_subcode;
    if (crRes.status >= 400 && crSubcode === 2446433) {
      crRes = await this.post(`${this.accountId}/adcreatives`, {
        name: `${args.name} Creative`,
        object_story_spec: makeStorySpec(false),
      });
      if (crRes.kind === 'timeout') return { kind: 'ambiguous', code: 'provider_timeout', message: 'Meta ad creative create timed out' };
    }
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
        clickUrlPushed: true,
        providerStatus: launchStatus,
      },
    };
  }

  async getCampaignStatus(providerCampaignId: string): Promise<'ACTIVE' | 'PAUSED' | 'DELETED' | null> {
    if (!providerCampaignId) return null;
    const res = await this.get(`${encodeURIComponent(providerCampaignId)}?fields=status,effective_status`);
    if (res.kind === 'timeout') return null;
    if (res.status === 404) return 'DELETED';
    if (res.status >= 400) {
      const msg = this.errMsg(res.body, res.status);
      if (res.status === 400 && /does not exist|unsupported get request/i.test(msg)) return 'DELETED';
      return null;
    }
    const body = (res.body ?? {}) as { status?: string; effective_status?: string };
    const st = String(body.status ?? '').toUpperCase();
    const eff = String(body.effective_status ?? '').toUpperCase();
    if (st === 'DELETED' || st === 'ARCHIVED' || eff === 'DELETED' || eff === 'ARCHIVED') return 'DELETED';
    if (st === 'PAUSED' || eff === 'PAUSED') return 'PAUSED';
    if (st === 'ACTIVE') return 'ACTIVE';
    return null;
  }

  async fetchCampaignMetrics(query: MetricsFetchQuery): Promise<MetricsFetchOutcome> {
    const campaignId = query.providerCampaignId;
    if (!campaignId) return { kind: 'refused', code: 'missing_mapping', message: 'providerCampaignId required' };
    const since = typeof query.periodStart === 'string' && /^\d{4}-\d{2}-\d{2}/.test(query.periodStart) ? query.periodStart.slice(0, 10) : null;
    const until = typeof query.periodEnd === 'string' && /^\d{4}-\d{2}-\d{2}/.test(query.periodEnd) ? query.periodEnd.slice(0, 10) : null;
    const rangeParam =
      since && until
        ? `time_range=${encodeURIComponent(JSON.stringify({ since, until }))}`
        : 'date_preset=last_14d';
    const res = await this.get(
      `${encodeURIComponent(campaignId)}/insights?fields=impressions,clicks,spend,reach,actions,date_start,date_stop&time_increment=1&${rangeParam}`
    );
    if (res.kind === 'timeout') return { kind: 'refused', code: 'provider_unavailable', message: 'Meta insights timed out' };
    if (res.status === 401 || res.status === 403) return { kind: 'refused', code: 'provider_unauthorized', message: 'Meta token unauthorized' };
    if (res.status >= 400) return { kind: 'refused', code: 'provider_unavailable', message: this.errMsg(res.body, res.status) };
    // Insights amounts are in the ad account's currency (e.g. GBP). Never label them USD.
    const currency = await this.accountCurrency();
    if (!currency) return { kind: 'refused', code: 'provider_unavailable', message: 'Meta ad account currency unavailable' };

    const rows = Array.isArray((res.body as { data?: unknown[] } | null)?.data)
      ? ((res.body as { data: Array<Record<string, unknown>> }).data)
      : [];
    if (rows.length === 0) {
      // Meta Insights returns `data: []` when a live or paused campaign has 0 impressions in the queried window.
      // Emit a verified 0-metric observation clamped to a single UTC day (<= 24h) so ClickHouse's
      // daily delta filter accepts it instead of dropping multi-day lookback spans.
      const endMs = Date.parse(query.periodEnd);
      const endDate = Number.isFinite(endMs) ? new Date(endMs) : new Date();
      const utcDayStart = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate()));
      const clampedStart =
        endDate.getTime() > utcDayStart.getTime()
          ? utcDayStart.toISOString()
          : new Date(endDate.getTime() - 86_400_000).toISOString();
      return {
        kind: 'ok',
        observations: [
          {
            version: 1,
            platform: 'meta',
            accountId: this.accountId,
            campaignId,
            granularity: query.granularity,
            periodStart: clampedStart,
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
