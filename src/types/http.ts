import { z } from 'zod';

export const AD_PLATFORMS = ['reddit', 'microsoft', 'google', 'meta'] as const;
export type AdPlatform = (typeof AD_PLATFORMS)[number];

export const adsVerbSchema = z.enum([
  'ads.create_campaign',
  'ads.update_campaign',
  'ads.pause_campaign',
  'ads.resume_campaign',
  'create_campaign',
  'update_campaign',
  'pause_campaign',
  'resume_campaign',
]);
export type AdsVerb = z.infer<typeof adsVerbSchema>;

export const campaignActionRequestSchema = z
  .object({
    traceId: z.uuid(),
    workspaceId: z.string().min(1).max(256),
    userId: z.uuid(),
    goalId: z.uuid().optional(),
    verb: adsVerbSchema,
    args: z.record(z.string(), z.unknown()),
    idempotencyKey: z.string().min(1).max(128).optional(),
    decisionId: z.string().min(1).max(128).optional(),
    commandId: z.string().min(1).max(128).optional(),
    /** user (default): the owner approved this action; policy: an owner-delegated action policy. */
    initiatedBy: z.enum(['user', 'policy', 'system']).optional(),
    goalLifetimeCap: z.number().positive().optional(),
    goalDailyCap: z.number().positive().optional(),
  })
  .strict();
export type CampaignActionRequest = z.infer<typeof campaignActionRequestSchema>;

export const preflightRequestSchema = z
  .object({
    workspaceId: z.string().min(1).max(256),
    userId: z.uuid(),
    goalId: z.uuid().optional(),
    verb: z.string().min(1).max(128).optional(),
    platform: z.enum(AD_PLATFORMS).optional(),
    probaCampaignId: z.string().min(1).max(128).optional(),
    mappingRequired: z.boolean(),
  })
  .strict();
export type PreflightRequest = z.infer<typeof preflightRequestSchema>;

export const campaignValidateRequestSchema = z
  .object({
    workspaceId: z.string().min(1).max(256),
    userId: z.uuid(),
    goalId: z.uuid().optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    platform: z.enum(AD_PLATFORMS).optional(),
    targeting: z.unknown().optional(),
  })
  .strict()
  .refine((b) => b.args !== undefined || b.platform !== undefined, { message: 'args or platform is required' });
export type CampaignValidateRequest = z.infer<typeof campaignValidateRequestSchema>;

export const metricsFetchRequestSchema = z
  .object({
    traceId: z.uuid(),
    workspaceId: z.string().min(1).max(256),
    userId: z.uuid(),
    goalId: z.uuid().optional(),
    probaCampaignId: z.string().min(1).max(128),
    periodStart: z.iso.datetime(),
    periodEnd: z.iso.datetime(),
    granularity: z.enum(['hour', 'day']).default('day'),
    timezone: z.string().min(1).max(64).optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
    providerAccountId: z.string().min(1).max(128).optional(),
    initiatedBy: z.enum(['user', 'policy', 'system']).optional(),
  })
  .strict();
export type MetricsFetchRequest = z.infer<typeof metricsFetchRequestSchema>;

export type AdsDomainResult =
  | {
      ok: true;
      data: {
        probaCampaignId: string;
        version?: number;
        landingPageUrl?: string;
        mappings?: Array<{
          probaCampaignId: string;
          provider: AdPlatform;
          providerCampaignId: string;
          providerAdGroupId?: string;
          providerAdId?: string;
        }>;
        [key: string]: unknown;
      };
    }
  | { ok: false; code: string; message: string };
