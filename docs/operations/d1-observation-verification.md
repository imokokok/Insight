# Verify seven days of D1 observation schedule continuity

> **Status — P2 closed 2027-01-01 (superseded by the D1 hourly cutover).**
> The "seven consecutive successful scheduled daily runs + empty price_records
> table" acceptance gate is retired. The D1 hourly cutover (PR #1264 onward)
> writes `price_records` from the reviewed feed registry publisher, so the table
> is intentionally populated, not empty; the empty-table gate can never hold in
> the current architecture. In addition, the GitHub cron trigger could not hit
> the fixed 13:17–14:17 UTC slot (observed triggers landed 17:43–23:20 UTC), so
> the window guard rejected 20/20 scheduled runs and the seven-day continuity
> requirement was theoretically unreachable. The scheduled trigger of
> `d1-price-records-observation.yml` has been removed; the workflow remains
> available via `workflow_dispatch` for an ad-hoc indexed read-only probe. The
> former retention probe was re-pointed from "table must stay empty" to "the
> publisher write path is alive" (newest `observed_at_ms` present).
>
> This document is retained as the decision record for the closure; the verifier
> and window-guard scripts remain in the tree but are no longer wired to a
> schedule.

This local verifier checks schedule continuity for the D1 observation workflow. A PASS means seven consecutive daily slots have a completed, successful scheduled run from the configured workflow on main. It does not prove that the D1 table is empty.

The verifier reads the cron expression from .github/workflows/d1-price-records-observation.yml. The current schedule is 17 13 \* \* \* in GitHub's default UTC, or 13:17 UTC each day. The start date is an explicit YYYY-MM-DD value, and the verifier checks that date plus the next six UTC dates.

## Run it

Use previously exported GitHub Actions workflow-run API metadata:

    node scripts/maintenance/verify-d1-observation.mts --start-date YYYY-MM-DD --workflow-id 446690746 /path/to/runs.json

The input may be a JSON array or an object containing a workflow_runs or runs array. Each scheduled run must include:

- repository.full_name exactly equal to imokokok/Insight
- path exactly equal to .github/workflows/d1-price-records-observation.yml@refs/heads/main
- workflow_id equal to the pinned ID 446690746 and the required --workflow-id value
- event, head_branch or headBranch, status, conclusion, and created_at or createdAt

The path and its @refs/heads/main suffix are compared exactly; repository prefixes and alternate refs do not match. A run is considered only when event=schedule and head branch=main. The target workflow ID is pinned in the verifier as 446690746. The task coordinator independently verified it with a read-only GitHub REST GET to /repos/imokokok/Insight/actions/workflows/d1-price-records-observation.yml. The CLI requires --workflow-id and rejects any value other than the pinned ID; every run's workflow_id must also match. If GitHub deletes and recreates this workflow, independently verify the new ID and update the code constant, tests, and this document together.

A local JSON file is not cryptographically authenticated. PASS only means the supplied field values satisfy these checks; it does not prove who exported or edited the file. Use an unmodified GitHub run API export as the evidence input. The pinned workflow ID is independent of, and is never inferred from, the JSON being checked.

Timestamps must be ISO 8601 values with Z or an explicit UTC offset, and the timestamp's calendar date must round-trip as a valid date. The timestamp is converted to UTC. To allow for GitHub schedule queue delay, creation time must fall from the configured cron minute up to, but not including, 60 minutes after that minute, on the corresponding UTC date. For schedules near midnight, a delayed run just after midnight maps back to the preceding scheduled date.

Manual workflow_dispatch runs, other events, non-main branches, wrong repositories, wrong workflow paths or IDs, runs outside this time window, and runs outside the seven-day window do not fill slots. A slot counts only when status=completed and conclusion is exactly success. Failed, cancelled, in-progress, and other non-success attempts are reported; an unsuccessful attempt makes its slot fail even if another run in that slot succeeded.

## Separate empty-table gate

The observation script records rows_returned in d1-price-records-observation.json and in the GitHub step summary. The workflow attempts to upload the JSON artifact with three-day retention. Run metadata alone does not contain rows_returned, and this verifier does not download, read, or correlate artifacts or logs.

Therefore, a schedule-continuity PASS is not P2 empty-table acceptance. Keep the data gate separate: for every one of the seven qualifying runs, verify an authoritative observation record with outcome=success and rows_returned=0. A missing artifact or row result, a non-success outcome, or any nonzero rows_returned leaves that gate unverified or failed. Do not infer an empty table from the bounded query's rows_read/written metrics or from a successful workflow conclusion.

The verifier exits with status 0 for schedule-continuity PASS, 1 when the seven-day continuity requirement is not met, and 2 for malformed input or an unsupported workflow schedule.

## Offline and read-only behavior

The verifier reads only the local workflow YAML and the supplied metadata JSON (or standard input when the input path is -). It does not call GitHub, Cloudflare, or Supabase APIs, inspect environment variables or secrets, read D1, or write to a database or workflow file.
