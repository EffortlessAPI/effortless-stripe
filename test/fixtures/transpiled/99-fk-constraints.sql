-- ============================================================================
-- 99-fk-constraints.sql — FK CONSTRAINTS (off by default)
-- ============================================================================
-- Demos must never fail on FK violations, so init-db.sh SKIPS this file
-- unless EFFORTLESS_ENFORCE_FKS=true is set in the environment.
--
--   EFFORTLESS_ENFORCE_FKS=true bash init-db.sh    # apply constraints
--   bash init-db.sh                                # leave them documented but unenforced
--
-- The rulebook always documents the FK relationships, and 01-drop-and-create-tables.sql
-- always installs the supporting indexes inline. This file just declares the actual
-- enforcement. Idempotent: every constraint is dropped if present, then added.
-- ============================================================================

-- Registrations
ALTER TABLE registrations DROP CONSTRAINT IF EXISTS fk_registrations_participant;
ALTER TABLE registrations ADD CONSTRAINT fk_registrations_participant
  FOREIGN KEY (participant) REFERENCES participants (participant_id);

-- ProductPrices
ALTER TABLE product_prices DROP CONSTRAINT IF EXISTS fk_product_prices_product;
ALTER TABLE product_prices ADD CONSTRAINT fk_product_prices_product
  FOREIGN KEY (product) REFERENCES products (product_id);

-- Payments
ALTER TABLE payments DROP CONSTRAINT IF EXISTS fk_payments_registration;
ALTER TABLE payments ADD CONSTRAINT fk_payments_registration
  FOREIGN KEY (registration) REFERENCES registrations (registration_id);
ALTER TABLE payments DROP CONSTRAINT IF EXISTS fk_payments_participant;
ALTER TABLE payments ADD CONSTRAINT fk_payments_participant
  FOREIGN KEY (participant) REFERENCES participants (participant_id);
ALTER TABLE payments DROP CONSTRAINT IF EXISTS fk_payments_product_price;
ALTER TABLE payments ADD CONSTRAINT fk_payments_product_price
  FOREIGN KEY (product_price) REFERENCES product_prices (product_price_id);
ALTER TABLE payments DROP CONSTRAINT IF EXISTS fk_payments_subscription;
ALTER TABLE payments ADD CONSTRAINT fk_payments_subscription
  FOREIGN KEY (subscription) REFERENCES subscriptions (subscription_id);

-- Refunds
ALTER TABLE refunds DROP CONSTRAINT IF EXISTS fk_refunds_payment;
ALTER TABLE refunds ADD CONSTRAINT fk_refunds_payment
  FOREIGN KEY (payment) REFERENCES payments (payment_id);

-- Subscriptions
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS fk_subscriptions_participant;
ALTER TABLE subscriptions ADD CONSTRAINT fk_subscriptions_participant
  FOREIGN KEY (participant) REFERENCES participants (participant_id);
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS fk_subscriptions_product_price;
ALTER TABLE subscriptions ADD CONSTRAINT fk_subscriptions_product_price
  FOREIGN KEY (product_price) REFERENCES product_prices (product_price_id);

-- 9 FK constraint(s) declared (off unless EFFORTLESS_ENFORCE_FKS=true).
