-- Support bounded newest-first wallet history reads for one authenticated user.
-- The key order matches the user_id equality filter and created_at/id cursor.
BEGIN;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE INDEX IF NOT EXISTS "credit_ledger_user_created_id_idx"
  ON "public"."credit_ledger" USING "btree" ("user_id", "created_at" DESC, "id" DESC);

COMMENT ON INDEX "public"."credit_ledger_user_created_id_idx" IS
  'Supports newest-first, keyset-paginated reads of a user credit ledger.';

COMMIT;
