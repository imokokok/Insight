-- Move the 1800-second coverage ledger start slot from the provisional
-- 2026-12-23T12:00:00Z marker to 2026-12-23T11:00:00Z so the first slot after
-- deploy (11:30Z) is accepted. Enrollment timestamps still bound expected
-- counts, so no pre-enrollment slots are counted as missing.
UPDATE coverage_slo_d1_rollout
SET start_slot = 1798023600
WHERE cadence_seconds = 1800
  AND policy_id = '0x633ca10530e5e042cdb31518afc4e02891adcc22e072011f52891a708cafe54f'
  AND start_slot = 1798027200;
