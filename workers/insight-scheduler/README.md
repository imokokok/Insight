# Insight Staging scheduler Worker

This standalone Worker is isolated from `insight-web`. It has one Cron Trigger (`*/30 * * * *`) and an allowlist containing only `snapshot-collect.yml` on the `wt/feat-p1-collect-scheduler` branch. It cannot dispatch Production `collect.yml` or any hourly workflow. The dedicated Worker name is `insight-scheduler-staging` so a deploy cannot replace a production Worker with the former shared name.

The checked-in configuration defaults to `SCHEDULER_MODE=dry-run`. Dry-run logs the workflow name and deterministic `scheduled_for` timestamp without calling GitHub. Keep dispatch disabled until the staging slot-key check passes and the 24-hour audit is accepted. Dispatch mode requires the exact Staging branch and the only permitted workflow. Store a fine-grained GitHub token with Actions: write access as the Worker secret `GITHUB_TOKEN`; never place it in this directory or repository variables.

Run locally from this directory with `npx wrangler dev --test-scheduled`. Then invoke `/cdn-cgi/local/scheduled?format=json` on the local port printed by Wrangler. The endpoint supports cron and time query parameters for deterministic simulations. Local runs remain dry-run unless explicitly configured otherwise.

Deploy this Worker only after the Staging workflow is available on the default branch and the Staging checks pass. Deploy with `npx wrangler deploy` and set the secret with `npx wrangler secret put GITHUB_TOKEN`. This Staging Worker does not replace any GitHub production schedules. A separate production scheduler requires a reviewed routing and cadence migration that removes duplicate schedules, restricts the workflow allowlist, and passes the production cutover gates.
