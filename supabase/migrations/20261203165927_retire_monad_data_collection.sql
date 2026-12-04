-- Stop recurring Monad-specific collection and deactivate Monad oracle feeds.
-- Preserve all historical observations, DEX events, and sync cursors.

BEGIN;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
  v_job_exists boolean;
  v_unscheduled boolean;
  v_updated_rows integer;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM cron.job WHERE jobname = 'github-dispatch-monad-dex-market'
  ) INTO v_job_exists;

  IF v_job_exists THEN
    SELECT cron.unschedule('github-dispatch-monad-dex-market') INTO v_unscheduled;
    IF NOT v_unscheduled OR EXISTS (
      SELECT 1 FROM cron.job WHERE jobname = 'github-dispatch-monad-dex-market'
    ) THEN
      RAISE EXCEPTION 'Monad DEX dispatch job was not removed';
    END IF;
    RAISE NOTICE 'Removed 1 scheduled job: github-dispatch-monad-dex-market';
  ELSE
    RAISE NOTICE 'No active github-dispatch-monad-dex-market job existed';
  END IF;

  UPDATE public.oracle_feeds
  SET is_active = false,
      deactivated_reason = 'manual',
      deactivated_at = now(),
      updated_at = now()
  WHERE chain_id = 143
    AND is_active = true;
  GET DIAGNOSTICS v_updated_rows = ROW_COUNT;
  RAISE NOTICE 'Deactivated % active Monad oracle_feeds rows', v_updated_rows;

END;
$$;

COMMIT;
