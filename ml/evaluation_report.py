"""Create a compact, downloadable record for one ML retraining evaluation."""

from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
from typing import Any


def object_value(value: Any, name: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise RuntimeError(f"{name} must be a JSON object")
    return value


def count_tree(value: Any, name: str) -> None:
    """Validate aggregate row counts at the JSON persistence boundary."""
    if isinstance(value, dict):
        for key, child in value.items():
            count_tree(child, f"{name}.{key}")
        return
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise RuntimeError(f"{name} must be a non-negative integer")


def finite_or_none(value: Any) -> int | float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if math.isfinite(value) else None


def safe_text(value: Any) -> str:
    return str(value).replace("|", "\\|").replace("\n", " ").replace("\r", " ")


def read_object(path: Path, name: str) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"Could not read {name}: {exc}") from exc
    return object_value(value, name)


def horizon_record(name: str, payload: Any, current_split_support: Any) -> dict[str, Any]:
    current_split_support = object_value(
        current_split_support, f"horizon {name} current split support"
    )
    for split_name in ("train", "validation", "test"):
        split = object_value(
            current_split_support.get(split_name),
            f"horizon {name} {split_name} support",
        )
        for count_name in (
            "rows",
            "positiveRows",
            "negativeRows",
            "positiveEpisodes",
            "marketReferenceRows",
            "priceEvents",
            "deviationEvents",
            "divergenceEvents",
        ):
            count_tree(split.get(count_name), f"horizon {name} {split_name}.{count_name}")
    if payload is None:
        return {
            "name": name,
            "status": "not_trained",
            "currentSplitSupport": current_split_support,
            "sameWindowComparison": None,
        }
    payload = object_value(payload, f"horizon {name}")
    metrics = payload.get("metrics")
    metrics = object_value(metrics, f"horizon {name} metrics") if metrics is not None else {}
    comparison = payload.get("regressionComparison")
    if not isinstance(comparison, dict) or comparison.get("population") != "current_test_window":
        comparison = None
    else:
        candidate = comparison.get("candidate")
        incumbent = comparison.get("incumbent")
        if not isinstance(candidate, dict) or not isinstance(incumbent, dict):
            raise RuntimeError(f"Horizon {name} has an invalid same-window comparison")
        comparison = {
            "testStart": comparison.get("testStart"),
            "testEnd": comparison.get("testEnd"),
            "testRows": finite_or_none(comparison.get("nTest")),
            "positiveRows": finite_or_none(comparison.get("nPositiveTest")),
            "candidate": {
                key: finite_or_none(candidate.get(key))
                for key in ("auc", "average_precision", "brier_raw", "brier_calibrated")
            },
            "incumbent": {
                key: finite_or_none(incumbent.get(key))
                for key in ("auc", "average_precision", "brier_raw", "brier_calibrated")
            },
        }
    return {
        "name": name,
        "status": "candidate_evaluated" if comparison else "no_current_window_candidate",
        "currentSplitSupport": current_split_support,
        "support": {
            key: finite_or_none(metrics.get(key))
            for key in (
                "n_train",
                "n_validation",
                "n_test",
                "n_positive_train",
                "n_positive_validation",
                "n_positive_test",
                "n_positive_episodes_test",
                "n_calibration",
                "n_positive_calibration",
                "n_market_reference_test",
                "n_pos_price_test",
                "n_pos_deviation_test",
                "n_pos_divergence_test",
            )
        },
        "selection": {
            "candidateFamily": safe_text(metrics.get("selected_candidate", "unknown")),
            "treeCount": finite_or_none(metrics.get("selected_tree_count")),
            "meanApSkill": finite_or_none(metrics.get("selection_mean_ap_skill")),
            "foldApSkills": metrics.get("selection_fold_ap_skills"),
        },
        "sameWindowComparison": comparison,
    }


def build_report(
    model: dict[str, Any],
    context: dict[str, Any],
    *,
    gate_outcome: str,
    evaluation_only: bool,
    run_id: str,
    run_attempt: str,
    commit_sha: str,
    lookback_weeks: str,
) -> dict[str, Any]:
    input_context = object_value(context.get("input"), "evaluation context input")
    source_rows = object_value(context.get("sourceRows"), "evaluation context sourceRows")
    dataset = object_value(context.get("dataset"), "evaluation context dataset")
    count_tree(source_rows, "evaluation context sourceRows")
    for count_name in ("examples", "marketReferenceRows"):
        count_tree(dataset.get(count_name), f"evaluation context dataset.{count_name}")
    reference_coverage = dataset.get("marketReferenceCoverage")
    if reference_coverage is not None and (
        isinstance(reference_coverage, bool)
        or not isinstance(reference_coverage, (int, float))
        or not math.isfinite(reference_coverage)
        or not 0 <= reference_coverage <= 1
    ):
        raise RuntimeError("evaluation context dataset.marketReferenceCoverage is invalid")
    dataset_horizons = object_value(
        dataset.get("horizons"), "evaluation context dataset horizons"
    )
    for horizon_name in ("1h", "6h"):
        horizon_data = object_value(
            dataset_horizons.get(horizon_name),
            f"evaluation context dataset {horizon_name}",
        )
        count_tree(horizon_data, f"evaluation context dataset {horizon_name}")
    split_support = object_value(
        context.get("horizonSplits"), "evaluation context horizonSplits"
    )
    horizons_value = model.get("horizons")
    if horizons_value is None:
        horizons_value = {}
    horizons_value = object_value(horizons_value, "model horizons")
    horizons = [
        horizon_record(name, horizons_value.get(name), split_support.get(name))
        for name in ("1h", "6h")
    ]
    return {
        "schemaVersion": 1,
        "workflow": {
            "runId": run_id,
            "runAttempt": run_attempt,
            "commitSha": commit_sha,
            "lookbackWeeks": lookback_weeks,
            "evaluationOnly": evaluation_only,
            "gateOutcome": gate_outcome,
        },
        "model": {
            "active": model.get("active") is True,
            "trainedAt": model.get("trainedAt"),
            "inactiveReason": safe_text(model.get("inactiveReason", "")),
            "featureSchemaVersion": finite_or_none(model.get("featureSchemaVersion")),
            "labelSpecVersion": finite_or_none(model.get("labelSpecVersion")),
            "evaluationSpecVersion": finite_or_none(model.get("evaluationSpecVersion")),
        },
        "input": {
            "lookbackWeeks": input_context.get("lookbackWeeks"),
            "cutoff": input_context.get("cutoff"),
            "exportCapturedAt": input_context.get("exportCapturedAt"),
            "exportWatermark": input_context.get("exportWatermark"),
            "combinedWatermark": input_context.get("combinedWatermark"),
        },
        "sourceRows": source_rows,
        "dataset": dataset,
        "horizons": horizons,
    }


def display(value: Any) -> str:
    if value is None:
        return "—"
    if isinstance(value, float):
        return f"{value:.4f}"
    return safe_text(value)


def render_markdown(report: dict[str, Any]) -> str:
    workflow = report["workflow"]
    model = report["model"]
    input_data = report["input"]
    dataset = report["dataset"]
    source_rows = report["sourceRows"]
    run_url = os.environ.get("GITHUB_SERVER_URL", "https://github.com")
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    run_id = workflow["runId"]
    run_link = f"[{run_id}]({run_url}/{repository}/actions/runs/{run_id})" if repository else run_id
    reference_coverage = finite_or_none(dataset.get("marketReferenceCoverage"))
    reference_coverage_text = (
        f"{reference_coverage:.1%}" if reference_coverage is not None else "—"
    )
    dataset_horizons = dataset.get("horizons")
    if not isinstance(dataset_horizons, dict):
        dataset_horizons = {}
    positives_by_horizon = ", ".join(
        f"{name}: {display(values.get('positiveRows'))} positives / "
        f"{display(values.get('divergenceEvents'))} divergences"
        for name, values in dataset_horizons.items()
        if name in {"1h", "6h"} and isinstance(values, dict)
    )
    lines = [
        "## ML retraining evaluation record",
        "",
        f"- Workflow run: {run_link} (attempt {safe_text(workflow['runAttempt'])})",
        f"- Commit: `{safe_text(workflow['commitSha'])}`",
        f"- Gate: **{safe_text(workflow['gateOutcome'])}**; "
        f"evaluation-only: **{workflow['evaluationOnly']}**",
        f"- Model active: **{model['active']}**; trained at: {display(model['trainedAt'])}",
        f"- Label/evaluation spec: {display(model['labelSpecVersion'])} / "
        f"{display(model['evaluationSpecVersion'])}",
        f"- Input lookback: {safe_text(workflow['lookbackWeeks'])} weeks; "
        f"cutoff: {display(input_data['cutoff'])}",
        f"- Export watermark: `{display(input_data['exportWatermark'])}`",
        f"- Combined data watermark: `{display(input_data['combinedWatermark'])}`",
        "",
        "### Data context",
        "",
        f"- Labeled examples: {display(dataset.get('examples'))}; market-reference rows: "
        f"{display(dataset.get('marketReferenceRows'))}; coverage: {reference_coverage_text}",
        f"- Full-dataset event support: {positives_by_horizon or '—'}",
        f"- Exported source rows: `{json.dumps(source_rows.get('exported'), sort_keys=True)}`",
        f"- Primary Supabase rows: "
        f"`{json.dumps(source_rows.get('primarySupabase'), sort_keys=True)}`",
        f"- Merged rows: `{json.dumps(source_rows.get('merged'), sort_keys=True)}`",
        f"- Version-compatible live checks/examples: "
        f"`{json.dumps(source_rows.get('flywheel'), sort_keys=True)}`",
        "",
        "### Horizon comparison",
        "",
        "Brier is reported before and after calibration. Lower is better. Candidate and incumbent "
        "values below are scored on the exact same test window.",
        "",
        (
            "| Horizon | State | Window | Test rows | Positives / episodes | "
            "Divergence positives | Candidate AUC / AP | Candidate Brier raw / calibrated | "
            "Incumbent AUC / AP | Incumbent Brier raw / calibrated |"
        ),
        "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for horizon in report["horizons"]:
        support = horizon["support"] if "support" in horizon else {}
        comparison = horizon["sameWindowComparison"]
        if comparison:
            candidate = comparison["candidate"]
            incumbent = comparison["incumbent"]
            window = f"{display(comparison['testStart'])}–{display(comparison['testEnd'])}"
            candidate_auc_ap = (
                f"{display(candidate['auc'])} / {display(candidate['average_precision'])}"
            )
            candidate_brier = (
                f"{display(candidate['brier_raw'])} / "
                f"{display(candidate['brier_calibrated'])}"
            )
            incumbent_auc_ap = (
                f"{display(incumbent['auc'])} / {display(incumbent['average_precision'])}"
            )
            incumbent_brier = (
                f"{display(incumbent['brier_raw'])} / "
                f"{display(incumbent['brier_calibrated'])}"
            )
            test_rows = display(comparison["testRows"])
            positives = display(comparison["positiveRows"])
        else:
            test_support = horizon["currentSplitSupport"].get("test", {})
            if test_support.get("start") and test_support.get("end"):
                window = f"{display(test_support['start'])}–{display(test_support['end'])}"
            else:
                window = "—"
            candidate_auc_ap = candidate_brier = incumbent_auc_ap = incumbent_brier = "—"
            test_rows = display(test_support.get("rows"))
            positives = display(test_support.get("positiveRows"))
        if comparison:
            episode_count = display(support.get("n_positive_episodes_test"))
            divergence = display(support.get("n_pos_divergence_test"))
        else:
            episode_count = display(test_support.get("positiveEpisodes"))
            divergence = display(test_support.get("divergenceEvents"))
        lines.append(
            f"| {safe_text(horizon['name'])} | {safe_text(horizon['status'])} | {window} | "
            f"{test_rows} | {positives} / {episode_count} | {divergence} | "
            f"{candidate_auc_ap} | {candidate_brier} | {incumbent_auc_ap} | {incumbent_brier} |"
        )
    if not model["active"] and model["inactiveReason"]:
        lines.extend(["", f"Inactive reason: {safe_text(model['inactiveReason'])}"])
    lines.extend(
        [
            "",
            "This artifact contains aggregate metrics and row counts only. "
            "Exported training records are not uploaded.",
            "",
        ]
    )
    return "\n".join(lines)


def parse_bool(value: str) -> bool:
    if value.lower() in {"true", "1", "yes"}:
        return True
    if value.lower() in {"false", "0", "no"}:
        return False
    raise argparse.ArgumentTypeError("expected true or false")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--context", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--gate-outcome", choices=("promote", "retain"), required=True)
    parser.add_argument("--evaluation-only", type=parse_bool, default=False)
    args = parser.parse_args()

    model = read_object(args.model, "candidate model")
    context = read_object(args.context, "evaluation context")
    report = build_report(
        model,
        context,
        gate_outcome=args.gate_outcome,
        evaluation_only=args.evaluation_only,
        run_id=os.environ.get("GITHUB_RUN_ID", "local"),
        run_attempt=os.environ.get("GITHUB_RUN_ATTEMPT", "1"),
        commit_sha=os.environ.get("GITHUB_SHA", "unknown"),
        lookback_weeks=os.environ.get("ML_TRAINING_LOOKBACK_WEEKS", "unknown"),
    )
    args.output_dir.mkdir(parents=True, exist_ok=True)
    json_path = args.output_dir / "evaluation.json"
    markdown_path = args.output_dir / "summary.md"
    json_path.write_text(
        json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8"
    )
    markdown = render_markdown(report)
    markdown_path.write_text(markdown, encoding="utf-8")
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as summary_file:
            summary_file.write(markdown)
    print(f"Wrote aggregate evaluation record to {json_path} and {markdown_path}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
