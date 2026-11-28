import { describe, expect, it } from 'vitest';
import { withSpendBounds, MAX_CAMPAIGN_DAYS } from './spend-bounds.js';
import type { ParsedAdsArgs } from './verbs.js';

const NOW = new Date('2026-11-28T12:00:00Z');
const base: ParsedAdsArgs = { verb: 'ads.create_campaign', name: 'reel', dailyBudget: 3, currency: 'GBP', platform: 'meta' };

describe('G1 invariant: every create carries a lifetime cap and an end date', () => {
  it('derives cap = daily x days and a default 7-day end when the caller sends neither', () => {
    const out = withSpendBounds(base, NOW);
    expect(out.lifetimeBudget).toBe(21);
    expect(out.schedule?.startTime).toBe('2026-11-28T12:00:00Z');
    expect(out.schedule?.endTime).toBe('2026-12-05T12:00:00Z');
  });

  it('never lets lifetimeBudget exceed daily x days', () => {
    const out = withSpendBounds({ ...base, lifetimeBudget: 500, schedule: { startTime: '2026-11-28T12:00:00Z', endTime: '2026-12-01T12:00:00Z' } }, NOW);
    expect(out.lifetimeBudget).toBe(9);
  });

  it('keeps a smaller caller cap', () => {
    expect(withSpendBounds({ ...base, lifetimeBudget: 5 }, NOW).lifetimeBudget).toBe(5);
  });

  it('refuses an end date in the past and a campaign longer than the maximum', () => {
    expect(() => withSpendBounds({ ...base, schedule: { startTime: '2026-11-01T00:00:00Z', endTime: '2026-11-02T00:00:00Z' } }, NOW)).toThrow(/future/);
    const tooLong = new Date(NOW.getTime() + (MAX_CAMPAIGN_DAYS + 2) * 86_400_000).toISOString();
    expect(() => withSpendBounds({ ...base, schedule: { startTime: NOW.toISOString(), endTime: tooLong } }, NOW)).toThrow(/maximum/);
  });

  it('property: for any daily budget and length the cap is finite, positive and <= daily x days', () => {
    for (let daily = 0.5; daily <= 50; daily += 3.7) {
      for (let d = 1; d <= MAX_CAMPAIGN_DAYS; d += 5) {
        const end = new Date(NOW.getTime() + d * 86_400_000).toISOString();
        const out = withSpendBounds({ ...base, dailyBudget: daily, schedule: { startTime: NOW.toISOString(), endTime: end } }, NOW);
        expect(out.lifetimeBudget).toBeGreaterThan(0);
        expect(out.lifetimeBudget!).toBeLessThanOrEqual(Math.round(daily * d * 100) / 100 + 1e-9);
        expect(out.schedule?.endTime).toBeTruthy();
      }
    }
  });
});
