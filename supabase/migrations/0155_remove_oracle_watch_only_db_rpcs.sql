-- Retire Oracle Watch-only database execution paths while preserving its
-- historical tables and records. Feed-health collection uses the shared
-- application signal and does not call these functions.

BEGIN;

DROP TRIGGER IF EXISTS enforce_product_window_cap ON public.oracle_watch_windows;
DROP FUNCTION IF EXISTS public.enforce_product_window_cap();

DROP FUNCTION IF EXISTS public.reserve_oracle_watch_window_poll(uuid);
DROP FUNCTION IF EXISTS public.get_oracle_watch_history(text, text, integer, text);

COMMIT;
