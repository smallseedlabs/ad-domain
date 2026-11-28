import { describe, expect, it } from 'vitest';
import { META_GRAPH_API_BASE, MetaAdsAdapter } from './adapter.js';
import type { HttpRequest, HttpTransport } from '../http.js';

// Meta Marketing API expiry dates (marketing-api-changelog/versions). Calls on an expired
// version are refused, so a stale pin silently breaks every Meta launch and metrics pull.
const EXPIRED_MAJOR_VERSIONS_UP_TO = 24; // v24.0 expired 10 Nov 2026

describe('Meta Marketing API version', () => {
  it('is pinned to a version Meta still serves', () => {
    const match = /graph\.facebook\.com\/v(\d+)\.0$/.exec(META_GRAPH_API_BASE);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThan(EXPIRED_MAJOR_VERSIONS_UP_TO);
  });

  it('sends every call to the pinned version', async () => {
    const urls: string[] = [];
    const http: HttpTransport = {
      async request(req: HttpRequest) {
        urls.push(req.url);
        return { status: 200, headers: {}, bodyText: JSON.stringify({ id: 'act_1', account_status: 1, currency: 'GBP' }) };
      },
    };
    const adapter = new MetaAdsAdapter({ accessToken: 'test-token', adAccountId: '1' }, http);
    await adapter.connectionState('ws');
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url.startsWith(`${META_GRAPH_API_BASE}/`)).toBe(true);
  });
});
