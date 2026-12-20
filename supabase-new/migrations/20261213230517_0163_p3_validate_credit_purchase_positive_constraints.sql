-- Validate the pre-existing credit-purchase checks in a separate forward
-- migration. The baseline created them NOT VALID so new writes were checked
-- immediately while the existing-row scan remained a separate rollout gate.
BEGIN;

ALTER TABLE public.credit_purchases
  VALIDATE CONSTRAINT credit_purchases_credits_positive;

ALTER TABLE public.credit_purchases
  VALIDATE CONSTRAINT credit_purchases_price_positive;

COMMIT;
