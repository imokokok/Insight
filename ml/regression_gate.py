#!/usr/bin/env python3
"""Deployment gate for scheduled ML retraining.

The incumbent and candidate must be compared on the candidate run's current
test window. Historical metrics describe different rolling populations and are
not valid champion/challenger evidence.
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
from dataclasses import dataclass, field

AUC_DROP_TOLERANCE = 0.03
AP_DROP_TOLERANCE = 0.03
BRIER_RISE_TOLERANCE = 0.02
# Fewer than 20 positive rows made recent 1h test AP swing sharply with only a
# few incidents. Keep the incumbent until the current window has more support.
MIN_COMPARISON_POSITIVES = 20
MIN_COMPARISON_EPISODES = 10
COMPARISON_METRICS = ("auc", "average_precision", "brier_calibrated")


@dataclass
class GateAssessment:
    invalid: list[str] = field(default_factory=list)
    rejected: list[str] = field(default_factory=list)
    info: list[str] = field(default_factory=list)


def horizons(model: dict) -> dict:
    if model.get("version") == 2:
        payloads = model.get("horizons")
        if not isinstance(payloads, dict) or any(
            payload is not None and not isinstance(payload, dict)
            for payload in payloads.values()
        ):
            raise ValueError("Model horizons must be an object of horizon objects or nulls.")
        return {name: payload for name, payload in payloads.items() if payload}
    return {"6h": model} if model.get("trees") else {}


def finite_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def assess_candidate(candidate: dict, incumbent: dict | None) -> GateAssessment:
    """Separate an unsafe export from a valid candidate that did not improve."""
    result = GateAssessment()
    if not isinstance(candidate, dict) or type(candidate.get("active")) is not bool:
        result.invalid.append("Candidate model must be an object with a boolean active field.")
        return result
    if incumbent is not None and (
        not isinstance(incumbent, dict) or type(incumbent.get("active")) is not bool
    ):
        result.invalid.append("Incumbent model must be an object with a boolean active field.")
        return result
    if not candidate.get("active"):
        if incumbent and incumbent.get("active"):
            result.rejected.append("New model is inactive. Keeping the last-known-good deployed model.")
        else:
            result.invalid.append("No active candidate or incumbent model is available.")
        return result

    incumbent_horizons = {}
    if incumbent and incumbent.get("active"):
        try:
            incumbent_horizons = horizons(incumbent)
        except ValueError as exc:
            result.invalid.append(f"Active incumbent has invalid horizons: {exc}")
            return result

    try:
        candidate_horizons = horizons(candidate)
    except ValueError as exc:
        result.invalid.append(f"Active candidate has invalid horizons: {exc}")
        return result
    if "6h" not in candidate_horizons:
        result.invalid.append("Active model has no 6h horizon.")
        return result
    evaluation_version = candidate.get("evaluationSpecVersion", 0)
    if (
        not isinstance(evaluation_version, int)
        or isinstance(evaluation_version, bool)
        or evaluation_version < 0
    ):
        result.invalid.append(f"Active model has invalid evaluationSpecVersion: {evaluation_version}")
        return result
    preserved = candidate.get("preservedHorizons", {})
    if not isinstance(preserved, dict):
        result.invalid.append("Candidate preservedHorizons must be an object when present.")
        return result
    for name, payload in candidate_horizons.items():
        if name in preserved:
            if payload != incumbent_horizons.get(name):
                result.invalid.append(
                    f"Horizon {name} is marked preserved but does not exactly match the incumbent."
                )
                continue
            result.info.append(
                f"Horizon {name} preserved from the incumbent; candidate did not have enough support."
            )
            continue
        metrics = payload.get("metrics")
        thresholds = payload.get("riskThresholds")
        if not isinstance(metrics, dict):
            result.invalid.append(f"Horizon {name} metrics must be an object.")
            metrics = {}
        if not isinstance(thresholds, dict):
            result.invalid.append(f"Horizon {name} riskThresholds must be an object.")
            thresholds = {}
        medium, high = thresholds.get("medium"), thresholds.get("high")
        if not isinstance(payload.get("trees"), list) or not payload["trees"]:
            result.invalid.append(f"Horizon {name} has no exported trees.")
        if (
            not finite_number(medium)
            or not finite_number(high)
            or not 0 < medium < high < 1
        ):
            result.invalid.append(f"Horizon {name} exported invalid operating thresholds: {thresholds}")
        for key in COMPARISON_METRICS + (
            "validation_recall_at_high_threshold", "recall_at_high_threshold"
        ):
            value = metrics.get(key)
            if not finite_number(value) or not 0 <= value <= 1:
                result.invalid.append(f"Horizon {name} exported invalid {key}: {value}")
        positives = metrics.get("n_positive_test")
        if not isinstance(positives, int) or isinstance(positives, bool) or positives < 0:
            result.invalid.append(f"Horizon {name} exported invalid n_positive_test: {positives}")
        if evaluation_version >= 4:
            episodes = metrics.get("n_positive_episodes_test")
            if (
                not isinstance(episodes, int)
                or isinstance(episodes, bool)
                or episodes < 0
                or (isinstance(positives, int) and episodes > positives)
            ):
                result.invalid.append(
                    f"Horizon {name} exported invalid n_positive_episodes_test: {episodes}"
                )
            elif episodes < MIN_COMPARISON_EPISODES:
                result.rejected.append(
                    f"Horizon {name} test window has too few positive episodes "
                    f"({episodes} < {MIN_COMPARISON_EPISODES})."
                )
        if (
            finite_number(metrics.get("validation_recall_at_high_threshold"))
            and metrics["validation_recall_at_high_threshold"] < 0.10
        ):
            result.rejected.append(f"Horizon {name} high tier misses the validation recall floor.")
        if isinstance(positives, int) and positives < MIN_COMPARISON_POSITIVES:
            result.rejected.append(
                f"Horizon {name} test window has too few positives "
                f"({positives} < {MIN_COMPARISON_POSITIVES})."
            )
        if (
            isinstance(positives, int)
            and positives >= MIN_COMPARISON_POSITIVES
            and finite_number(metrics.get("recall_at_high_threshold"))
            and metrics["recall_at_high_threshold"] <= 0
        ):
            result.rejected.append(f"Horizon {name} high tier caught no positives on the test window.")

    if not incumbent or not incumbent.get("active"):
        result.info.append("No active incumbent model; regression comparison skipped.")
        return result

    if incumbent.get("labelSpecVersion") != candidate.get("labelSpecVersion"):
        result.info.append("Label specification changed; accepting a new comparison baseline.")
        return result

    for name in sorted(set(incumbent_horizons) - set(candidate_horizons)):
        result.rejected.append(f"Horizon {name} disappeared from the active candidate model.")
    checks = (
        ("AUC", "auc", -AUC_DROP_TOLERANCE, False),
        ("average precision", "average_precision", -AP_DROP_TOLERANCE, False),
        ("calibrated Brier", "brier_calibrated", BRIER_RISE_TOLERANCE, True),
    )
    for name in sorted(set(candidate_horizons) & set(incumbent_horizons)):
        payload = candidate_horizons[name]
        if name in preserved:
            continue
        comparison = payload.get("regressionComparison")
        if not isinstance(comparison, dict) or comparison.get("population") != "current_test_window":
            result.invalid.append(
                f"Horizon {name} has no same-window incumbent comparison; refusing an "
                "apples-to-oranges historical metric comparison."
            )
            continue
        exported_metrics = payload.get("metrics")
        if not isinstance(exported_metrics, dict):
            result.invalid.append(f"Horizon {name} metrics must be an object.")
            continue
        comparison_positives = comparison.get("nPositiveTest")
        if (
            not isinstance(comparison_positives, int)
            or isinstance(comparison_positives, bool)
            or comparison_positives != exported_metrics.get("n_positive_test")
        ):
            result.invalid.append(f"Horizon {name} current test positive count is inconsistent.")
            continue
        candidate_metrics = comparison.get("candidate")
        incumbent_metrics = comparison.get("incumbent")
        if not isinstance(candidate_metrics, dict) or not isinstance(incumbent_metrics, dict):
            result.invalid.append(f"Horizon {name} same-window metrics must be objects.")
            continue
        if comparison_positives < MIN_COMPARISON_POSITIVES:
            continue
        for label, key, tolerance, lower_is_better in checks:
            new_value = candidate_metrics.get(key)
            old_value = incumbent_metrics.get(key)
            exported_value = exported_metrics.get(key)
            if not all(finite_number(value) and 0 <= value <= 1 for value in (new_value, old_value, exported_value)):
                result.invalid.append(f"Horizon {name} {label} same-window metric is unavailable.")
                continue
            if abs(new_value - exported_value) > 1e-12:
                result.invalid.append(f"Horizon {name} {label} comparison is stale or inconsistent.")
                continue
            delta = new_value - old_value
            regressed = delta > tolerance if lower_is_better else delta < tolerance
            status = "REGRESSION" if regressed else "OK"
            result.info.append(
                f"{name} same-window: incumbent {label} {old_value:.4f} -> "
                f"candidate {new_value:.4f} (delta {delta:+.4f}) {status}"
            )
            if regressed:
                result.rejected.append(
                    f"Horizon {name} {label} crossed its same-window regression tolerance."
                )
    return result


def preserve_missing_incumbent_horizons(candidate: dict, incumbent: dict | None) -> list[str]:
    """Keep compatible incumbent horizons when a candidate cannot train them.

    This allows a validated 6h improvement to ship while the incumbent 1h
    horizon remains active. It never weakens a candidate horizon's own gate.
    """
    if not isinstance(incumbent, dict) or not incumbent.get("active"):
        return []
    candidate_horizons = candidate.get("horizons")
    incumbent_horizons = incumbent.get("horizons")
    if not isinstance(candidate_horizons, dict) or not isinstance(incumbent_horizons, dict):
        return []

    # Every horizon embeds its own trees, thresholds, calibration, and feature
    # names. Keep only models whose input and label contracts are identical.
    compatible_fields = (
        "version",
        "featureSchemaVersion",
        "labelSpecVersion",
        "labelDefinition",
        "featureNames",
    )
    if any(candidate.get(key) != incumbent.get(key) for key in compatible_fields):
        return []
    existing_preserved = candidate.get("preservedHorizons", {})
    if not isinstance(existing_preserved, dict):
        return []

    preserved = {}
    candidate_metrics = candidate.get("metrics")
    incumbent_metrics = incumbent.get("metrics")
    if not isinstance(candidate_metrics, dict):
        candidate_metrics = {}
        candidate["metrics"] = candidate_metrics

    for name, payload in incumbent_horizons.items():
        if not isinstance(payload, dict) or isinstance(candidate_horizons.get(name), dict):
            continue
        candidate_horizons[name] = payload
        metrics = incumbent_metrics.get(name) if isinstance(incumbent_metrics, dict) else None
        candidate_metrics[name] = metrics if isinstance(metrics, dict) else payload.get("metrics", {})
        preserved[name] = {
            "trainedAt": incumbent.get("trainedAt", "unknown"),
            "reason": "candidate_horizon_unavailable",
        }

    if preserved:
        candidate["preservedHorizons"] = {**existing_preserved, **preserved}
    return sorted(preserved)


def evaluate_gate(candidate: dict, incumbent: dict | None) -> tuple[list[str], list[str]]:
    """Return (errors, informational lines) for existing callers."""
    result = assess_candidate(candidate, incumbent)
    return result.invalid + result.rejected, result.info


def load_incumbent_from_git(path: str) -> dict | None:
    result = subprocess.run(
        ["git", "show", f"HEAD:{path}"],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        return None
    return json.loads(result.stdout)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="ml/models/oracle_risk_model.json")
    args = parser.parse_args()

    try:
        with open(args.model) as candidate_file:
            candidate = json.load(candidate_file)
        incumbent = load_incumbent_from_git(args.model)
    except (OSError, json.JSONDecodeError) as exc:
        print(f"::error::Could not load model JSON: {exc}")
        return 1
    preserved_horizons = preserve_missing_incumbent_horizons(candidate, incumbent)
    result = assess_candidate(candidate, incumbent)
    for line in result.info:
        print(line)
    if preserved_horizons:
        print(
            "Preserving incumbent horizon(s) in the candidate model: "
            + ", ".join(preserved_horizons)
        )
    for error in result.invalid:
        print(f"::error::{error}")
    for reason in result.rejected:
        print(f"::notice::{reason}")
    if result.invalid:
        return 1
    if result.rejected:
        return 2
    if preserved_horizons:
        try:
            with open(args.model, "w", encoding="utf-8") as candidate_file:
                json.dump(candidate, candidate_file, indent=2)
                candidate_file.write("\n")
        except OSError as exc:
            print(f"::error::Could not write merged candidate model: {exc}")
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
