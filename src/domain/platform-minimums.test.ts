import { describe, expect, it } from 'vitest';
import { CompositeProviderAdapter } from '../providers/composite.js';
import { MetaAdsAdapter } from '../providers/meta/adapter.js';
import { ScriptedHttpTransport } from '../providers/scripted-http.js';
import { readPlatformMinimums } from './platform-minimums.js';

describe('platform minimums are read from the platform, never invented', () => {
  it('Meta: reports minimum_budgets for the connected account in major units, with its source', async () => {
    const http = new ScriptedHttpTransport([
      { status: 200, body: { data: [{ currency: 'GBP', min_daily_budget_imp: 75, min_daily_budget_video_views: 75, min_daily_budget_high_freq: 2976, min_daily_budget_low_freq: 372 }] } },
    ]);
    const provider = new CompositeProviderAdapter({ meta: new MetaAdsAdapter({ accessToken: 't', adAccountId: 'act_1' }, http) });
    const r = await readPlatformMinimums(provider, 'ws', 'meta');
    expect(r).toMatchObject({ ok: true, platform: 'meta', currency: 'GBP', source: 'platform_api', endpoint: 'GET /act_1/minimum_budgets' });
    if (r.ok) expect(r.fields).toEqual({ min_daily_budget_imp: 0.75, min_daily_budget_video_views: 0.75, min_daily_budget_high_freq: 29.76, min_daily_budget_low_freq: 3.72 });
  });

  it('a platform that exposes none (Reddit) answers ok:false, never a number', async () => {
    const provider = new CompositeProviderAdapter({ reddit: { name: 'r', configured: true } as never });
    const r = await readPlatformMinimums(provider, 'ws', 'reddit');
    expect(r).toMatchObject({ ok: false, code: 'not_exposed_by_platform_api' });
    expect(Object.keys(r)).not.toContain('fields');
  });

  it('an API failure is reported, not turned into a default', async () => {
    const http = new ScriptedHttpTransport([{ status: 400, body: { error: { message: 'bad token' } } }]);
    const provider = new CompositeProviderAdapter({ meta: new MetaAdsAdapter({ accessToken: 't', adAccountId: 'act_1' }, http) });
    const r = await readPlatformMinimums(provider, 'ws', 'meta');
    expect(r.ok).toBe(false);
  });
});
