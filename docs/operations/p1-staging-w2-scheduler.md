# Retired P1 W2 native GitHub scheduler

This document is retained as a pointer and historical record. It is not an
activation procedure. The native GitHub Actions schedule workflow and its
schedule-only helper have been removed from the source tree. Do not re-enable,
recreate, or dispatch that clock. The supported W2 path is the Staging
`pg_cron` + `pg_net` dispatcher documented in the
[canonical runbook](p1-staging-pg-cron-w2.md).

## Historical failure evidence

The two recorded 24-hour native-schedule attempts failed because no expected
scheduler run or child `snapshot-collect.yml` run appeared by the strict
cutoff. No Staging capture/write was evidenced, and the cause remains unknown.
Workflow `445129184` was subsequently recorded as `disabled_manually`; both
`P1_STAGING_W2_START_AT` and `P1_STAGING_W2_END_AT` were verified absent. Keep
those failed runs and the cleanup record as historical evidence. Do not infer a
cause or treat either interval as continuous coverage. See the dated P1 entries
in [Insight database implementation status](insight-database-implementation-status.md).

## Historical W1 readback

The recorded W1 interval was `2026-12-07T16:00:00.000Z`–
`2026-12-07T18:00:00.000Z`. Its four expected `slot_ms` keys were
`1796659200000`, `1796661000000`, `1796662800000`, and `1796664600000`.
The bounded readback returned four rows, `slots_in_window=4`, and all four keys
present. This evidence is separate from W2 and does not count toward W2's
required 48 slots. The complete historical run result and URL remain with the
formal evidence record.
