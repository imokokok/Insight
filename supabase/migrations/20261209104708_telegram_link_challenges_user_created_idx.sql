-- Support per-Telegram-account link throttling and targeted challenge revoke.
BEGIN;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE INDEX IF NOT EXISTS "telegram_link_challenges_user_created_idx"
  ON "public"."telegram_link_challenges" USING "btree" ("telegram_user_id", "created_at" DESC);

COMMENT ON INDEX "public"."telegram_link_challenges_user_created_idx" IS
  'Supports per-Telegram-account recent challenge counts and targeted revocation.';

COMMIT;
