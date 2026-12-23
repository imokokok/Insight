-- Activate the 1800-second strict coverage SLO ledger on D1 for the current
-- strict-300s policy (0x633ca10530e5e042cdb31518afc4e02891adcc22e072011f52891a708cafe54f).
-- Start slot 1798027200 = 2026-12-23T12:00:00Z, aligned to the 30-minute cadence.
INSERT INTO coverage_slo_d1_rollout (cadence_seconds, policy_id, start_slot, enabled, retention_ready)
VALUES (1800, '0x633ca10530e5e042cdb31518afc4e02891adcc22e072011f52891a708cafe54f', 1798027200, 1, 1);
