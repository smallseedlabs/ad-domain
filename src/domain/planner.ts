import type { AdPlatform } from '../types/http.js';

/** @deprecated No product floor: the operator total may be any positive amount. Kept so existing imports compile. */
export const MIN_TEST_BUDGET = 0;
/** @deprecated Not enforced. The brain chooses the objective; we do not fall back at an invented daily rate. */
export const PURCHASE_OPT_MIN_DAILY_BUDGET = 0;

export type PlannerObjective =
  | 'OUTCOME_TRAFFIC'
  | 'OUTCOME_AWARENESS'
  | 'OUTCOME_LEADS'
  | 'OUTCOME_SALES';

export type PlannerOptimizationGoal =
  | 'LINK_CLICKS'
  | 'LANDING_PAGE_VIEWS'
  | 'IMPRESSIONS'
  | 'OFFSITE_CONVERSIONS';

export interface PlannerClamp {
  field: string;
  requested: unknown;
  applied: unknown;
  reason: string;
}

export interface PlannerInput {
  totalBudget: number;
  currency: string;
  durationDays?: number;
  platforms: AdPlatform[];
  geolocations: string[];
  hasPixel: boolean;
  pixelVerified: boolean;
  goalIntent?: 'traffic' | 'awareness' | 'leads' | 'sales';
  creativeFormat?: 'IMAGE' | 'VIDEO' | 'TEXT';
  requestedCells?: number;
  requestedDailyBudget?: number;
  caps: {
    maxDailyBudget: number;
    maxLifetimeBudget: number;
  };
}

export interface PlannerPlan {
  totalBudget: number;
  dailyBudget: number;
  currency: string;
  durationDays: number;
  platforms: AdPlatform[];
  cells: number;
  objective: PlannerObjective;
  optimizationGoal: PlannerOptimizationGoal;
  creativeFormat: 'IMAGE' | 'VIDEO' | 'TEXT';
  countries: string[];
  clamps: PlannerClamp[];
}

export type PlannerResult =
  | { ok: true; plan: PlannerPlan }
  | { ok: false; code: 'missing_targeting' | 'budget_below_minimum' | 'missing_platform'; message: string };

/** @deprecated Not a product floor. Cell dailies are the brain's, inside the goal total. */
export const MIN_CELL_DAILY_BUDGET = 0;
/** @deprecated Not a product cap. The brain chooses how many cells. */
export const MAX_CELLS = Number.POSITIVE_INFINITY;

export function planCampaign(input: PlannerInput): PlannerResult {
  const countries = input.geolocations
    .map((g) => g.trim().toUpperCase())
    .filter((g) => /^[A-Z]{2}$/.test(g));

  if (countries.length === 0) {
    return {
      ok: false,
      code: 'missing_targeting',
      message: 'At least one ISO-2 country code in geolocations is required.',
    };
  }

  if (input.platforms.length === 0) {
    return {
      ok: false,
      code: 'missing_platform',
      message: 'At least one target platform is required.',
    };
  }

  if (!Number.isFinite(input.totalBudget) || input.totalBudget <= 0) {
    return {
      ok: false,
      code: 'budget_below_minimum',
      message: `Total budget must be a positive number (the operator's lifetime total).`,
    };
  }

  const clamps: PlannerClamp[] = [];

  let totalBudget = input.totalBudget;
  if (totalBudget > input.caps.maxLifetimeBudget) {
    clamps.push({
      field: 'totalBudget',
      requested: totalBudget,
      applied: input.caps.maxLifetimeBudget,
      reason: 'Clamped to workspace maxLifetimeBudget cap',
    });
    totalBudget = input.caps.maxLifetimeBudget;
  }

  const durationDays = Math.min(30, Math.max(1, Math.round(input.durationDays ?? 7)));

  const platforms = [...input.platforms];

  // The brain decides the cell count. This calculator only honours an explicit request, else one cell per platform.
  let cells = platforms.length;
  if (typeof input.requestedCells === 'number' && input.requestedCells >= 1) {
    cells = Math.floor(input.requestedCells);
  }

  const defaultDaily = Math.floor((totalBudget / durationDays) * 100) / 100;
  let dailyBudget =
    typeof input.requestedDailyBudget === 'number' && input.requestedDailyBudget > 0
      ? input.requestedDailyBudget
      : defaultDaily;

  if (dailyBudget > input.caps.maxDailyBudget) {
    clamps.push({
      field: 'dailyBudget',
      requested: dailyBudget,
      applied: input.caps.maxDailyBudget,
      reason: 'Clamped to workspace maxDailyBudget cap',
    });
    dailyBudget = input.caps.maxDailyBudget;
  }

  const intent = input.goalIntent ?? 'traffic';
  const hasVerifiedPixel = input.hasPixel && input.pixelVerified;

  let objective: PlannerObjective = 'OUTCOME_TRAFFIC';
  let optimizationGoal: PlannerOptimizationGoal = 'LINK_CLICKS';

  if (intent === 'awareness') {
    objective = 'OUTCOME_AWARENESS';
    optimizationGoal = 'IMPRESSIONS';
  } else if ((intent === 'sales' || intent === 'leads') && hasVerifiedPixel) {
    objective = intent === 'sales' ? 'OUTCOME_SALES' : 'OUTCOME_LEADS';
    optimizationGoal = 'OFFSITE_CONVERSIONS';
  } else if ((intent === 'sales' || intent === 'leads') && !hasVerifiedPixel) {
    clamps.push({
      field: 'objective',
      requested: intent === 'sales' ? 'OUTCOME_SALES' : 'OUTCOME_LEADS',
      applied: 'OUTCOME_TRAFFIC',
      reason: 'Conversion pixel missing or unverified; falling back to traffic',
    });
  }

  return {
    ok: true,
    plan: {
      totalBudget,
      dailyBudget,
      currency: input.currency.toUpperCase(),
      durationDays,
      platforms,
      cells,
      objective,
      optimizationGoal,
      creativeFormat: input.creativeFormat ?? 'IMAGE',
      countries,
      clamps,
    },
  };
}
