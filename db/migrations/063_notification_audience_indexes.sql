-- The normalized 042 email key serves usual address lookups. Index only
-- the historical spellings that need the JavaScript compatibility check.
CREATE INDEX IF NOT EXISTS auth_users_notice_legacy_email_idx ON auth_users (id)
  WHERE email COLLATE "C" ~ '[^!-~]|[A-Z]';

-- A launch needs the current purchase audience. Completed and non-purchase
-- subscriptions never enter this candidate scan.
CREATE INDEX IF NOT EXISTS orm_notice_purchase_audience_idx ON orm_rows ((payload->>'userId'))
  WHERE table_name='subscriptions' AND payload->>'source'='purchase'
    AND payload->>'state' IN ('active','cancel_at_period_end','grace');
