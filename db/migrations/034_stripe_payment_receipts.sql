-- No backfill from product.json or ORM. Only verified Stripe observations qualify.
CREATE TABLE IF NOT EXISTS stripe_payment_receipts (
  environment TEXT NOT NULL,
  order_id TEXT NOT NULL,
  payment_intent_id TEXT NOT NULL,
  live BOOLEAN NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  paid_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (environment, order_id),
  UNIQUE (environment, payment_intent_id)
);
