-- Forward-only daily report artifacts. No historical copy or source cutover.
CREATE TABLE daily_report_artifacts (
  report_date TEXT PRIMARY KEY NOT NULL,
  payload_json TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
);
