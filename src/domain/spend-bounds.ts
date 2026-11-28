import { RequestValidationError } from '../errors.js';
import type { ParsedAdsArgs } from './verbs.js';

/** Default campaign length when the caller sends no end date. */
export const DEFAULT_CAMPAIGN_DAYS = 7;
/** Hard ceiling on a single campaign's length. */
export const MAX_CAMPAIGN_DAYS = 31;

const DAY_MS = 86_400_000;

function iso(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * G1 invariant: every campaign create carries a lifetime spend cap and an end date before
 * it reaches a provider. The lifetime cap is never above dailyBudget x days; when the caller
 * sends none it is exactly that. Ads never sends an open-ended or uncapped create.
 */
export function withSpendBounds(
  args: ParsedAdsArgs,
  now: Date,
  opts: { defaultDays?: number; maxDays?: number } = {}
): ParsedAdsArgs {
  if (args.verb !== 'ads.create_campaign') return args;
  const daily = args.dailyBudget;
  if (typeof daily !== 'number' || !(daily > 0)) {
    throw new RequestValidationError('dailyBudget (> 0) is required on ads.create_campaign');
  }
  const defaultDays = opts.defaultDays ?? DEFAULT_CAMPAIGN_DAYS;
  const maxDays = opts.maxDays ?? MAX_CAMPAIGN_DAYS;

  const requestedStart = args.schedule?.startTime ? new Date(args.schedule.startTime) : now;
  const start = requestedStart.getTime() < now.getTime() ? now : requestedStart;
  const end = args.schedule?.endTime ? new Date(args.schedule.endTime) : new Date(start.getTime() + defaultDays * DAY_MS);
  if (end.getTime() <= now.getTime() || end.getTime() <= start.getTime()) {
    throw new RequestValidationError('schedule.endTime must be in the future and after the start; Ads never launches without an end date');
  }
  const days = Math.ceil((end.getTime() - start.getTime()) / DAY_MS);
  if (days > maxDays) {
    throw new RequestValidationError(`campaign length ${days} days exceeds the ${maxDays}-day maximum`);
  }
  const ceiling = Math.round(daily * days * 100) / 100;
  const lifetime = typeof args.lifetimeBudget === 'number' ? Math.min(args.lifetimeBudget, ceiling) : ceiling;
  return {
    ...args,
    lifetimeBudget: lifetime,
    schedule: { ...(args.schedule ?? {}), startTime: iso(start), endTime: iso(end) },
  };
}
