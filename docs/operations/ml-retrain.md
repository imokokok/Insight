# Scheduled ML retraining

The scheduled job trains a candidate, compares it with the deployed model on
the candidate's current test window, and publishes only a candidate that passes
the regression gate. A trained candidate is not automatically a better model.

## Run outcomes

- **Ready for promotion:** the candidate passes all quality and export checks;
  the workflow validates the model and cron bundles, then opens a pull request
  with the required Quality Gate and CodeQL checks. Merging that reviewed PR is
  the only path to `main` and production deployment.
- **Model retained:** the candidate is valid but fails a quality floor, has too
  few positive test examples, or regresses against the incumbent. The job
  succeeds with a notice and summary. The deployed model stays in place.
- **Workflow failed:** the model export or same-window comparison is invalid,
  or a training/dependency/validation step fails. Investigate before rerunning.

## Controlled lookback experiments

Scheduled runs use an eight-week window. A manual dispatch can select 8 or 12
weeks. Use `evaluation_only` for a longer-window comparison: it runs the
same data checks, training, and regression gate, writes the candidate metrics
to the run summary, and skips model PR creation and watermark caching. This
keeps the experiment from changing the production model or suppressing a later
scheduled run. Compare per-horizon calibration support, independent positive
episodes, market-reference coverage, and same-window incumbent metrics before
changing the scheduled window. Keep the current eight-week schedule until a
candidate is supported and passes the existing promotion gate.

The gate does not relax AUC, average precision, calibrated Brier, recall, or
threshold requirements when a candidate is rejected. To investigate repeated
retentions, compare train/validation/test positive counts and label prevalence,
event types, market-reference coverage, and per-asset-class calibration. Use
rolling time windows for tuning and keep the final test window untouched until
promotion evaluation. Fix missing or inconsistent input data before trying
more model configurations. Never force a rejected candidate into production to
make the scheduled run green.

The 2026-09-19 run is an example: the 1h candidate scored 0.419 average
precision on validation but 0.106 on the test window. The incumbent scored
0.158 on that same test window; candidate AUC was 0.722 versus 0.776 for the
incumbent. The 6h candidate passed. The 1h regression correctly blocked the
combined model update. See [the run](https://github.com/imokokok/Insight/actions/runs/35441220811).

## Diagnosing the 1h instability

The committed 2026-09-10 model had 388 positives among 7,051 training rows
(5.50%), 17 among 1,490 validation rows (1.14%), and just 3 among 1,531
test rows (0.20%) for 1h. A three-event test set cannot establish a stable
promotion baseline. The 2026-09-19 retrain had 381/9,692 (3.93%) in training,
62/2,067 (3.00%) in validation, and 38/2,092 (1.82%) in test. It fetched
15,942 market-reference hours, with 35.4% of examples covered, plus 381,852
fine-price rows. A complete source outage does not explain that run. Its 1h
candidate was selected at validation AP 0.419 but reached test AP 0.106,
below the incumbent's 0.158 on the same test rows. That is a measured
generalization failure. The changing prevalence and validation/test gap do
not by themselves distinguish market regime changes, correlated event
episodes, or differences in data coverage by asset and period.

Training now logs prevalence, market-reference coverage, event types, and
stable/volatile breakdowns for every time split. It also counts positive
episodes so overlapping labels from one incident are visible. Compare those counts with
the 15-minute event spine, live-check outcomes, and market-reference collection
before tuning the model. A reference fetch failure stops training, and a total
loss of reference coverage relative to a deployed Track-B model retains the
incumbent. A candidate that omits an existing horizon is also retained rather
than silently removing the 1h signal. Promotion remains all-or-nothing; updating
6h independently requires a separately versioned per-horizon release policy.

## Candidate selection and calibration

Evaluation spec v4 selects model family and tree count using supported,
purged forward folds inside the training period. Each fold has separate fit,
early-stop, and candidate-scoring windows. Candidate scores are the
mean improvement in average precision above each fold's positive-prevalence
baseline. At least two folds must have enough positive and negative examples,
and the selected candidate must beat the baseline in at least two folds.

The later validation period is split again, with a horizon-length purge gap.
The earlier segment fits probability calibration; the later segment learns
medium/high alert thresholds. Each needs at least 10 positives and 10
negatives. The final test period is used only for reporting and the same-window
comparison with the deployed model. An evaluation-spec version change does not
bypass that comparison when the label definition is unchanged.

Promotion requires at least 20 positive test rows and 10 positive episodes per
exported horizon. These are conservative evidence floors, not a guarantee of
statistical precision: overlapping rows can come from the same incident.

## Data-source routing and unchanged windows

The retraining workflow exports its selected bounded window from Turso and
Archive B to runner-local files, then merges it with any still-readable hot
rows and compatible flywheel checks from primary Supabase project A. Scheduled
runs use eight weeks. Turso supplies the
current 15-minute stream, hourly projection, shared feed-health snapshot history, and only
vendor-licensed market-reference observations. Archive B supplies cold hourly
and fine-grained rows after transfer out of project A. The natural key is
`(timestamp, provider, symbol, chain_id)`; project A has precedence for
duplicate snapshot rows during migration. The full source and storage mapping
is in [Oracle ML data sources](oracle-ml-data-sources.md).

Archive B chunks are read by increasing `archive_id`, with every payload
checked against its SHA-256 checksum and declared row count. Turso reads are
bounded to the selected UTC window and fetched in pages. Supabase
PostgREST reads retain timestamp and primary-key pagination. An empty hourly
or 15-minute union, invalid manifest/checksum, or insufficient raw rows fails
training; it cannot be reported as a successful inactive-model write. A
verified unchanged source watermark skips expensive feature building and
training while retaining the incumbent model. The watermark covers both the
exported files and project-A inputs, including late-arriving live-check labels.

## Live outcome compatibility

The live backfill now writes `methodVersion: 2` into each non-null 1h/6h
outcome. It inspects both hourly and 15-minute snapshots for Track A, requires
two successful providers per observation, derives consensus from their raw
price median, and leaves an incomplete benign window unlabeled rather than
calling it a negative. Track B still uses hourly market-reference
observations. A live check's recorded consensus price is its baseline, so an
hourly row overwritten after the check cannot leak a future price into it.
Live-check examples also need to be in a currently normal state before
joining the onset training set.
Snapshot reads are paged under the database's 1,000-row response limit; a
failed page or a window exceeding the bounded read cap stays unlabeled.

The retrainer and realized-accuracy dashboard ignore older live outcomes that
have no `methodVersion: 2` marker. Existing evaluated rows are **not**
automatically relabeled by the scheduled backfill; they must not be treated as
evidence that the corrected method has been validated in production. If
historical live checks are needed, re-evaluate them in a controlled, bounded
backfill after verifying snapshot retention and database capacity. Until enough
new labeled checks and independent positive episodes accumulate, retain the
current model and keep live accuracy figures explicitly sample-size qualified.
The dashboard reads evaluated checks in 1,000-row pages and fails closed if its
50,000-row safety cap is reached, rather than silently reporting a partial
sample.
