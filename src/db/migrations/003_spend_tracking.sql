-- Spend tracking per campaign per UTC day + sync backoff metadata so active campaigns are never starved.
CREATE TABLE IF NOT EXISTS ads.campaign_daily_spend (
  workspace_id TEXT NOT NULL,
  goal_id UUID,
  proba_campaign_id UUID NOT NULL,
  platform TEXT NOT NULL,
  spend_date DATE NOT NULL,
  spend NUMERIC(14, 6) NOT NULL DEFAULT 0,
  impressions BIGINT NOT NULL DEFAULT 0,
  clicks BIGINT NOT NULL DEFAULT 0,
  conversions NUMERIC(14, 4) NOT NULL DEFAULT 0,
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, proba_campaign_id, spend_date)
);

CREATE INDEX IF NOT EXISTS idx_campaign_daily_spend_goal
  ON ads.campaign_daily_spend (workspace_id, goal_id, spend_date);

CREATE INDEX IF NOT EXISTS idx_campaign_daily_spend_workspace_date
  ON ads.campaign_daily_spend (workspace_id, spend_date);

ALTER TABLE ads.campaigns
  ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sync_error_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sync_next_retry_at TIMESTAMPTZ;
