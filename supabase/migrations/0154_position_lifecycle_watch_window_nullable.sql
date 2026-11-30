-- New Position Lifecycle purchases no longer create Oracle Watch windows.
-- Keep the nullable FK so historical lifecycle rows retain their old link.
ALTER TABLE public.position_lifecycles
  ALTER COLUMN window_id DROP NOT NULL;

COMMENT ON COLUMN public.position_lifecycles.window_id IS
  'Legacy Oracle Watch window link retained for historical lifecycle rows; new lifecycles leave it null.';
