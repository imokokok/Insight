-- Production measurements (2026-12-01 13:19 CST, read-only): both tables had
-- exact count(*) = 0, while price_records indexes occupied 12,525,568 bytes
-- and snapshot_archives indexes occupied 7,118,848 bytes. Rebuild only their
-- indexes; preserve both tables and every fallback/schema capability.
-- A short lock timeout avoids leaving the migration waiting behind a writer.
SET lock_timeout = '5s';

REINDEX TABLE public.price_records;
REINDEX TABLE public.snapshot_archives;
