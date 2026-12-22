-- The standalone daily report feature was removed (2026-12). Drop its
-- forward-only artifact table; the table held zero rows in production.
DROP TABLE IF EXISTS daily_report_artifacts;
