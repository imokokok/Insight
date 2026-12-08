#!/usr/bin/env python3
"""
Insight oracle-risk ML trainer (Phase 2, v2 — dual-horizon + enriched features).

Mines hourly_price_snapshots and de-duplicated, schema-versioned live checks
into labeled training examples, trains XGBoost binary classifiers, and exports
a self-verifying JSON model that the Next.js app scores in pure TypeScript (no
Python runtime in prod).

DUAL HORIZON: trains TWO models — a near-term 1h model (more actionable for live
trades) and a 6h model (the existing strategic horizon). The TS scorer exposes
both; the pre-trade check takes the worse (max) so either horizon flagging risk
raises the manipulationRiskScore. If the 1h split has too few positives, only
the 6h model is exported (the 1h horizon is set to null — graceful degradation).

Prediction task: given the cross-oracle state for an asset at hour T, will an
abnormal event follow in the next H hours? The label includes a consensus
price move >=5%, cross-oracle deviation >=8%, or oracle-versus-market
divergence >=2%, matching the safetyOutcomeService backfill.

ENRICHED FEATURES (22): the original 7 plus
  rolling_volatility_6h       rolling std of 1h consensus returns, 6h window
  deviation_velocity_3h       max_dev(T) - max_dev(T-3h)  (longer-term trend)
  participant_count_delta_1h providers online now vs 1h ago (drops = risk)
  max_deviation_zscore_24h   how anomalous is current dev vs 24h baseline
  agreement / outlier_count / stale_count / avg_reputation / min_reputation
                             v3 governance features from the 30-min Oracle
                             Watch spine (neutral-filled when unavailable)

EVALUATION: time-based train/validation/test split with PURGE + EMBARGO.
Forward folds inside train select the model and tree count. The later
validation period is divided into calibration and operating-threshold windows
with a label-horizon gap. The final test period is untouched until reporting.

CALIBRATION: each horizon exports a monotonic reliability table per asset class
(stable/volatile/default), fitted on the earlier validation segment. The TS scorer routes
scores through it so the Watch "high"
bucket means the same thing across asset classes.

Feature definitions are EXACTLY mirrored by src/lib/ml/inference.ts (see
FEATURE_NAMES below and featuresFromPreTrade there). The TS scorer maps by NAME,
so models with any subset of these features all score correctly (missing names
are filled from the exported neutralFill map, then 0).

Runs offline (GitHub Actions runner every 3 days, or locally). Not in the app
hot path. Writes a null model when there is too little data. An empty or
unreachable 30-min spine instead neutral-fills v3 features and training
continues.

Env:
  SUPABASE_URL            e.g. https://<ref>.supabase.co
  SUPABASE_SERVICE_ROLE_KEY   service-role key (read access to hourly_price_snapshots)
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd
import requests
import xgboost as xgb
from requests.adapters import HTTPAdapter
from sklearn.isotonic import IsotonicRegression
from sklearn.metrics import average_precision_score, brier_score_loss, precision_score, recall_score, roc_auc_score
from urllib3.util.retry import Retry

# --- Config (mirrors safetyOutcomeService.OUTCOME_THRESHOLDS) ----------------
HORIZONS = [1, 6]  # hours ahead to predict (1h near-term + 6h strategic)
PRICE_MOVE_PCT = 5.0
DEVIATION_PCT = 8.0
# Track-B: oracle-vs-market divergence threshold. |consensus - CEX ref| / ref
# >= this % within the horizon counts as abnormal — the external-truth label
# component that consensus-only labels cannot see. Mirrors
# safetyOutcomeService.OUTCOME_THRESHOLDS.marketDivergencePct.
MARKET_DIVERGENCE_PCT = 2.0
# ML staleness uses the same "old AND price-divergent" definition as the live
# consensus service. Age alone is not trustworthy for several oracle adapters.
STALE_SECONDS = 3600
STALE_DIVERGENCE_PCT = 2.0

# Label specification version. Bump (and mirror in safetyOutcomeService) every
# time the label definition changes so mined and flywheel labels stay
# comparable — the version is exported with the model.
LABEL_SPEC_VERSION = 2  # v2 = Track A (price/dev) OR Track B (market divergence)
OUTCOME_METHOD_VERSION = 2  # corrected dual-spine, quorum, and complete-negative backfill
EVALUATION_SPEC_VERSION = 4  # v4 = walk-forward selection + separate calibration/threshold windows
FEATURE_SCHEMA_VERSION = 5  # mirrors ML_FEATURE_SCHEMA_VERSION in inference.ts

MIN_TOTAL = 500
MIN_POSITIVES = 15  # per horizon; below this the horizon is skipped
# Evaluation metrics from only a handful of incidents are too unstable to
# become a deployment baseline. Require support in every temporal split before
# training/exporting a horizon.
MIN_EVALUATION_POSITIVES = 10
MIN_EVALUATION_NEGATIVES = 10
MIN_SELECTION_FOLDS = 2
SELECTION_FOLD_WINDOWS = ((0.40, 0.55), (0.60, 0.75), (0.80, 1.00))

# Assets treated as the "stable" class for per-class calibration. Everything
# else (ETH, BTC, ...) trains into the "volatile" class. Mirrors the live
# classifier in src/lib/ml/inference.ts assetClassFor() — keep both in sync.
STABLE_ASSETS = {"USDC", "USDT", "DAI", "USDS", "FDUSD", "TUSD", "PYUSD", "USD1"}

# Calibration bins are equal-width on the raw probability. Values are fitted
# by isotonic regression at bin centres, and counts describe validation data.
# A class with too few calibration rows/positives exports no class table and
# falls back to the default table at inference.
CALIBRATION_BINS = 10
CALIBRATION_MIN_ROWS = 200
CALIBRATION_MIN_POS = 10
# Fallbacks used only if validation cannot support learned operating cutoffs.
# Normal models select both thresholds on validation and report performance on
# the untouched test split, so the deployed boundary is versioned and useful.
RISK_MEDIUM_THRESHOLD = 0.10
RISK_HIGH_THRESHOLD = 0.15

# Only train on the last LOOKBACK_WEEKS of snapshots. Enough for the 6h
# eval-window labeling + the 24h rolling z-score feature plus a healthy train/
# test split, while BOUNDING the read from Supabase so the per-run load stays
# flat as the table grows.
LOOKBACK_WEEKS = int(os.environ.get("ML_TRAINING_LOOKBACK_WEEKS", "8"))

FEATURE_NAMES = [
    "max_deviation_pct",
    "cross_provider_spread_pct",
    "participant_count",
    "stale",
    "mean_deviation_pct",
    "stale_ratio",
    "deviation_velocity_1h",
    # --- v2 enriched features ---
    "rolling_volatility_6h",       # rolling std of 1h consensus returns (6h)
    "deviation_velocity_3h",       # max_dev(T) - max_dev(T-3h)
    "participant_count_delta_1h",  # participant_count(T) - participant_count(T-1)
    "max_deviation_zscore_24h",    # (dev - mean24) / std24
    # --- v3 governance features (from the 30-min Oracle Watch spine) ---
    # Neutral fill matches src/lib/ml/inference.ts featuresFromPreTrade defaults:
    #   agreement=1.0 (perfect ⇒ no signal), outlier/stale=0, reputation=0.5 (unknown).
    # They stay constant (harmless) until the 30-min spine accumulates enough rows.
    "agreement",                   # cross-provider agreement (0-1, mean of hour)
    "outlier_count",               # provider count flagged outlier (sum of hour)
    "stale_count",                 # provider count stale >=60s (sum of hour)
    "avg_reputation",              # mean provider reputation (0-1 normalized)
    "min_reputation",              # worst provider reputation (0-1 normalized)
    # --- v4 external-truth feature (from the CEX market-reference layer) ---
    # |consensus - CEX ref| / ref * 100. Neutral fill 0 (no divergence signal)
    # when the reference layer has no row for that (symbol, hour) — mirrors
    # the live neutral default in src/lib/ml/inference.ts featuresFromPreTrade.
    "oracle_vs_market_deviation_pct",  # consensus vs CEX reference divergence (%, abs)
    # --- v5 independent-market quality/liquidity context ---
    "market_reference_available",       # explicit missingness (1=fresh reference)
    "market_exchange_count",            # successful independent exchanges
    "market_cross_exchange_spread_pct", # disagreement inside the truth layer
    "market_bid_ask_spread_pct",         # median public top-of-book spread
    "market_log_volume",                 # log1p median 24h base volume
]

MODEL_PATH = os.path.join(os.path.dirname(__file__), "models", "oracle_risk_model.json")
VERIFICATION_SAMPLE_COUNT = 20
VERIFICATION_TOLERANCE = 0.01
PAGE_SIZE = 1000
EXPORTED_DATA_DIR = os.environ.get("ML_TRAINING_DATA_DIR", ".ml-training-data")
WATERMARK_PATH = os.environ.get("ML_TRAINING_STATE_PATH", ".ml-training-state/state.json")

# XGBoost params: small + CPU-friendly. base_score=0.5 => logit bias = 0.
# See ml/requirements.txt: pinned to xgboost 2.x because 3.0 changes GLM
# base_score init and breaks the pure-TS inference contract (logit bias = 0).
XGB_PARAMS = dict(
    n_estimators=320,
    base_score=0.5,
    objective="binary:logistic",
    eval_metric="aucpr",
    tree_method="hist",
    n_jobs=2,
    subsample=0.8,
    colsample_bytree=0.8,
    early_stopping_rounds=30,
    random_state=42,
)

# Small, bounded candidate set. Selection happens on validation PR-AUC because
# onset events are rare; the final test period remains untouched.
XGB_CANDIDATES = [
    {"name": "rank_auc", "n_estimators": 120, "max_depth": 4, "learning_rate": 0.2,
     "min_child_weight": 3, "reg_lambda": 1.0, "reg_alpha": 0.0, "eval_metric": "auc",
     "early_stopping_rounds": 20},
    {"name": "shallow", "max_depth": 2, "learning_rate": 0.05, "min_child_weight": 5,
     "reg_lambda": 2.0, "reg_alpha": 0.1},
    {"name": "balanced", "max_depth": 3, "learning_rate": 0.08, "min_child_weight": 4,
     "reg_lambda": 2.0, "reg_alpha": 0.0},
    {"name": "expressive", "max_depth": 4, "learning_rate": 0.08, "min_child_weight": 3,
     "reg_lambda": 1.0, "reg_alpha": 0.0},
]

HTTP = requests.Session()
HTTP.mount(
    "https://",
    HTTPAdapter(
        max_retries=Retry(
            total=5,
            connect=5,
            read=5,
            status=5,
            backoff_factor=0.5,
            status_forcelist=(429, 500, 502, 503, 504),
            allowed_methods=("GET",),
        )
    ),
)


def log(msg: str) -> None:
    print(f"[train] {msg}", flush=True)


def fetch_offset_pages(url: str, service_key: str, params: dict, source: str) -> list[dict]:
    """Read a PostgREST result to its terminal page, including server-capped pages.

    Some installations cap each response below PAGE_SIZE. Advancing by the
    actual row count avoids treating a short capped page as end-of-results.
    PostgREST can return 416 at EOF when the next Range starts past the last row.
    """
    auth_headers = {"apikey": service_key, "Authorization": f"Bearer {service_key}"}
    rows = []
    offset = 0
    while True:
        headers = {**auth_headers, "Range": f"{offset}-{offset + PAGE_SIZE - 1}"}
        response = HTTP.get(url, headers=headers, params=params, timeout=60)
        if response.status_code == 416:
            content_range = re.fullmatch(
                r"\s*\*/(\d+)\s*", response.headers.get("Content-Range", "")
            )
            if content_range and offset >= int(content_range.group(1)):
                return rows
        response.raise_for_status()
        chunk = response.json()
        if not isinstance(chunk, list) or any(not isinstance(row, dict) for row in chunk):
            raise RuntimeError(f"Invalid {source} response")
        if not chunk:
            return rows
        rows.extend(chunk)
        offset += len(chunk)


def fetch_snapshot_pages(
    base_url: str,
    service_key: str,
    table: str,
    timestamp_column: str,
    select: str,
    read_until: datetime | None = None,
) -> list[dict]:
    """Read a bounded snapshot window without exact counts or deep offsets.

    The timestamp index supports the time filter, while the primary key breaks
    ties between providers sampled at the same time. Keeping the upper bound
    fixed prevents newly collected future snapshots from extending the scan.
    """
    read_until = read_until or datetime.now(timezone.utc)
    cutoff = read_until - timedelta(weeks=LOOKBACK_WEEKS)
    url = base_url.rstrip("/") + f"/rest/v1/{table}"
    params = {
        "select": f"id,{select}",
        "is_success": "eq.true",
        "and": (
            f"({timestamp_column}.gte.{cutoff.isoformat()},"
            f"{timestamp_column}.lte.{read_until.isoformat()})"
        ),
        "order": f"{timestamp_column}.asc,id.asc",
    }
    if table in ("hourly_snapshot_history", "price_snapshot_history"):
        params["and"] = params["and"][:-1] + (
            f",archive_day.gte.{cutoff.date().isoformat()},"
            f"archive_day.lte.{read_until.date().isoformat()})"
        )
    headers = {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
        "Range": f"0-{PAGE_SIZE - 1}",
    }
    rows = []
    cursor = None
    while True:
        page_params = params.copy()
        if cursor is not None:
            last_time, last_id = cursor
            # Give the ordered timestamp/id index a simple seek bound. The OR
            # still breaks timestamp ties, but alone can choose BitmapOr plus
            # a sort or revisit older pages before applying the cursor filter.
            page_params[timestamp_column] = f"gte.{last_time}"
            page_params["or"] = (
                f"({timestamp_column}.gt.{last_time},"
                f"and({timestamp_column}.eq.{last_time},id.gt.{last_id}))"
            )
        response = HTTP.get(url, headers=headers, params=page_params, timeout=60)
        response.raise_for_status()
        chunk = response.json()
        if not isinstance(chunk, list) or any(not isinstance(row, dict) for row in chunk):
            raise RuntimeError(f"Invalid {table} response")
        if not chunk:
            break
        if any(
            type(row.get("id")) is not int
            or row["id"] <= 0
            or not isinstance(row.get(timestamp_column), str)
            for row in chunk
        ):
            raise RuntimeError(f"Invalid {table} snapshot cursor")
        next_cursor = (chunk[-1][timestamp_column], chunk[-1]["id"])
        if cursor is not None and (
            pd.Timestamp(next_cursor[0]), next_cursor[1]
        ) <= (pd.Timestamp(cursor[0]), cursor[1]):
            raise RuntimeError(f"{table} pagination did not advance")
        rows.extend(chunk)
        cursor = next_cursor
        # A short page can mean a server-side response cap, not end-of-data.
        # The seek cursor makes an empty page the unambiguous stop condition.
    return rows


def fetch_complete_snapshot_pages(
    base_url: str, service_key: str, table: str, timestamp_column: str, select: str,
) -> list[dict]:
    """Read indexed hot rows once, then each compressed cold chunk once.

    Expanding and sorting an eight-week union view for every 1,000-row page
    would repeatedly decompress the same history. Chunk keysets avoid that.
    Hot-first ordering also covers source rows moved atomically during this read.
    """
    read_until = datetime.now(timezone.utc)
    cutoff = read_until - timedelta(weeks=LOOKBACK_WEEKS)
    hot = fetch_snapshot_pages(base_url, service_key, table, timestamp_column, select, read_until)
    kind = "price" if table == "price_snapshots" else "hourly"
    params = {
        "select": "archive_id,kind,archive_day,provider,symbol,chain_id,row_count,checksum,payload",
        "kind": f"eq.{kind}",
        "and": f"(archive_day.gte.{cutoff.date().isoformat()},archive_day.lte.{read_until.date().isoformat()})",
        "order": "archive_id.asc",
    }
    url = base_url.rstrip("/") + "/rest/v1/snapshot_archive_exports"
    headers = {"apikey": service_key, "Authorization": f"Bearer {service_key}", "Range": "0-99"}
    cold = []
    last_id = 0
    while True:
        page_params = {**params, "archive_id": f"gt.{last_id}"}
        response = HTTP.get(url, headers=headers, params=page_params, timeout=60)
        response.raise_for_status()
        chunks = response.json()
        if not isinstance(chunks, list):
            raise RuntimeError("Invalid snapshot archive response")
        for chunk in chunks:
            if not isinstance(chunk, dict):
                raise RuntimeError("Invalid snapshot archive chunk")
            archive_id = chunk.get("archive_id")
            if type(archive_id) is not int or archive_id <= last_id or chunk.get("kind") != kind:
                raise RuntimeError("Invalid snapshot archive cursor or kind")
            payload = chunk.get("payload")
            if not isinstance(payload, str) or hashlib.sha256(payload.encode("utf-8")).hexdigest() != chunk.get("checksum"):
                raise RuntimeError("Snapshot archive checksum mismatch")
            entries = json.loads(payload)
            if not isinstance(entries, list) or type(chunk.get("row_count")) is not int or len(entries) != chunk["row_count"]:
                raise RuntimeError("Snapshot archive row count mismatch")
            for row in entries:
                if not isinstance(row, dict):
                    raise RuntimeError("Invalid archived snapshot row")
                timestamp = pd.Timestamp(row[timestamp_column])
                if timestamp.tzinfo is None or timestamp.tz_convert("UTC").date().isoformat() != chunk["archive_day"]:
                    raise RuntimeError("Snapshot archive timestamp mismatch")
                if any(row[name] != chunk[name] for name in ("provider", "symbol", "chain_id")):
                    raise RuntimeError("Snapshot archive feed identity mismatch")
                if type(row.get("id")) is not int or row["id"] <= 0 or type(row.get("is_success")) is not bool:
                    raise RuntimeError("Invalid archived snapshot identity or success flag")
                if row["is_success"] and cutoff <= timestamp.to_pydatetime() <= read_until:
                    cold.append({name: row[name] for name in ("id," + select).split(",")})
            last_id = archive_id
        # Always advance to an empty page: a server cap must not truncate history.
        if not chunks:
            break
    merged = {}
    for row in cold + hot:
        key = (pd.Timestamp(row[timestamp_column]), row["provider"], row["symbol"], row["chain_id"])
        merged[key] = row  # Hot replay overrides its archived natural key, as in SQL.
    return sorted(merged.values(), key=lambda row: (pd.Timestamp(row[timestamp_column]), row["id"]))


def fetch_rows(base_url: str, service_key: str) -> pd.DataFrame:
    """Page through hourly_price_snapshots via the PostgREST API.

    Reads only the last LOOKBACK_WEEKS of rows (see LOOKBACK_WEEKS) to keep the
    Supabase read flat over time.
    """
    log(f"Fetching hourly_price_snapshots (last {LOOKBACK_WEEKS} weeks)...")
    select = "symbol,snapshot_hour,provider,chain_id,price,deviation_pct,data_age_seconds,is_success"
    df = pd.DataFrame(fetch_complete_snapshot_pages(
        base_url, service_key, "hourly_price_snapshots", "snapshot_hour", select
    ))
    if df.empty:
        return df
    df = df.drop(columns=["id"])
    df["snapshot_hour"] = pd.to_datetime(df["snapshot_hour"], utc=True, format="mixed")
    for c in ("price", "deviation_pct", "data_age_seconds"):
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df = df.dropna(subset=["price"])
    df = df[df["price"] > 0]
    return df


def fetch_fine_rows(base_url: str, service_key: str) -> pd.DataFrame:
    """Fetch the existing 15-minute spine for higher-resolution future labels.

    Fine rows are NOT multiplied into four training examples per hour. They are
    used only to observe incidents that begin and recover between two hourly
    feature snapshots, preserving the live hourly feature contract and the
    effective number of independent prediction times.
    """
    select = "symbol,snapshot_ts,provider,chain_id,price,deviation_pct,data_age_seconds,is_success"
    fine = pd.DataFrame(fetch_complete_snapshot_pages(
        base_url, service_key, "price_snapshots", "snapshot_ts", select
    ))
    if fine.empty:
        return fine
    fine = fine.drop(columns=["id"])
    fine["snapshot_ts"] = pd.to_datetime(fine["snapshot_ts"], utc=True, format="mixed")
    for c in ("price", "deviation_pct", "data_age_seconds"):
        fine[c] = pd.to_numeric(fine[c], errors="coerce")
    fine = fine.dropna(subset=["price"])
    return fine[fine["price"] > 0]


def read_exported_rows(name: str) -> pd.DataFrame:
    """Load one bounded dataset exported from Turso and Archive B."""
    path = os.path.join(EXPORTED_DATA_DIR, f"{name}.json")
    with open(path, encoding="utf-8") as source:
        rows = json.load(source)
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise RuntimeError(f"Invalid exported ML dataset: {name}")
    return pd.DataFrame(rows)


def merge_snapshot_sources(
    existing: pd.DataFrame, exported: pd.DataFrame, timestamp_column: str
) -> pd.DataFrame:
    """Merge Turso/Archive B with project A; the project-A row has precedence."""
    frames = [frame.copy() for frame in (exported, existing) if frame is not None and not frame.empty]
    if not frames:
        return pd.DataFrame()
    merged = pd.concat(frames, ignore_index=True, sort=False)
    required = [timestamp_column, "provider", "symbol", "chain_id"]
    if any(column not in merged.columns for column in required):
        raise RuntimeError(f"Exported {timestamp_column} data is missing its natural key")
    merged[timestamp_column] = pd.to_datetime(merged[timestamp_column], utc=True, format="mixed")
    merged["chain_id"] = pd.to_numeric(merged["chain_id"], errors="raise").astype("int64")
    merged = merged.drop_duplicates(required, keep="last")
    return merged.sort_values([timestamp_column, "provider", "symbol", "chain_id"]).reset_index(drop=True)


def combined_data_watermark(manifest_watermark: str, frames: dict[str, pd.DataFrame]) -> str:
    digest = hashlib.sha256(manifest_watermark.encode("ascii"))
    sort_keys = {
        "hourly": ["snapshot_hour", "provider", "symbol", "chain_id"],
        "fine": ["snapshot_ts", "provider", "symbol", "chain_id"],
        "health": ["symbol", "snapshot_hour"],
        "market": ["symbol", "snapshot_hour"],
        "flywheel": ["created_at", "id"],
    }
    for name in sorted(frames):
        frame = frames[name]
        if frame.empty:
            serialized = "[]"
        else:
            ordered = frame.copy()
            keys = [column for column in sort_keys[name] if column in ordered.columns]
            if keys:
                ordered = ordered.sort_values(keys, kind="mergesort")
            ordered = ordered.reindex(sorted(ordered.columns), axis=1)
            serialized = ordered.to_json(orient="records", date_format="iso", double_precision=15)
        digest.update(name.encode("utf-8"))
        digest.update(serialized.encode("utf-8"))
    return digest.hexdigest()


def aggregate_exported_health_rows(raw: pd.DataFrame) -> pd.DataFrame:
    if raw.empty:
        return raw
    health = raw.copy()
    if "chain" in health.columns:
        health = health[health["chain"].isna()].copy()
    if health.empty:
        return pd.DataFrame()
    health["evaluated_at"] = pd.to_datetime(health["evaluated_at"], utc=True, format="mixed")
    health["snapshot_hour"] = health["evaluated_at"].dt.floor("h")
    columns = ["agreement", "outlier_count", "stale_count", "avg_reputation", "min_reputation"]
    for column in columns:
        health[column] = pd.to_numeric(health[column], errors="coerce")
    grouped = health.groupby(["symbol", "snapshot_hour"], sort=True)
    result = pd.DataFrame(
        {
            "agreement": grouped["agreement"].mean(),
            "outlier_count": grouped["outlier_count"].mean(),
            "stale_count": grouped["stale_count"].mean(),
            "avg_reputation": grouped["avg_reputation"].mean() / 100.0,
            "min_reputation": grouped["min_reputation"].min() / 100.0,
        }
    ).reset_index()
    return result


def fetch_flywheel_rows(base_url: str, service_key: str) -> pd.DataFrame:
    """Fetch live checks whose feature and label semantics exactly match."""
    cutoff = (datetime.now(timezone.utc) - timedelta(weeks=LOOKBACK_WEEKS)).isoformat()
    url = base_url.rstrip("/") + "/rest/v1/pre_trade_checks"
    params = {
        "select": (
            "id,asset,created_at,ml_feature_vector,outcome_label_1h,outcome_label_6h,"
            "outcome_1h,outcome_6h"
        ),
        "created_at": f"gte.{cutoff}",
        "feature_schema_version": f"eq.{FEATURE_SCHEMA_VERSION}",
        "label_spec_version": f"eq.{LABEL_SPEC_VERSION}",
        "ml_feature_vector": "not.is.null",
        # UUID breaks ties when multiple checks share a creation timestamp.
        "order": "created_at,id",
    }
    rows = fetch_offset_pages(url, service_key, params, "pre_trade_checks")
    frame = pd.DataFrame(rows)
    if not frame.empty:
        frame["created_at"] = pd.to_datetime(frame["created_at"], utc=True, format="mixed")
    return frame


# Neutral value for each v3 governance feature when a row has no 30-min Oracle
# Watch spine to source from. MUST mirror src/lib/ml/inference.ts
# featuresFromPreTrade defaults so training and all live scorers agree.
V3_NEUTRAL = {
    "agreement": 1.0,
    "outlier_count": 0,
    "stale_count": 0,
    "avg_reputation": 0.5,
    "min_reputation": 0.5,
}

# Per-feature fill for UNKNOWN feature names at inference time. v1/v2 features
# default to 0 (they are all magnitudes/counts where 0 = "no signal"); v3
# governance features carry their neutral prior. Exported into the model JSON
# so the TS scorer fills missing names from this map instead of a blind 0
# (a future feature whose neutral is not 0 would otherwise be silently
# mis-filled by older scorers).
NEUTRAL_FILL = {**{name: 0.0 for name in FEATURE_NAMES if name not in V3_NEUTRAL}, **V3_NEUTRAL}


def asset_class(symbol: str) -> str:
    """'stable' or 'volatile' — MUST mirror assetClassFor() in inference.ts."""
    return "stable" if symbol.upper() in STABLE_ASSETS else "volatile"


def compute_calibration(y_true: np.ndarray, proba: np.ndarray) -> dict:
    """Fit a monotonic reliability table on a validation split.

    Counts remain equal-width diagnostics, while calibrated values come from
    isotonic regression evaluated at each bin centre. Unlike independent bin
    rates this cannot make a higher raw risk map to a lower calibrated risk.
    """
    n = len(y_true)
    n_pos = int(np.sum(y_true))
    if n < CALIBRATION_MIN_ROWS or n_pos < CALIBRATION_MIN_POS:
        return None
    edges = np.linspace(0.0, 1.0, CALIBRATION_BINS + 1)
    idx = np.clip(np.digitize(proba, edges[1:-1], right=False), 0, CALIBRATION_BINS - 1)
    counts = np.bincount(idx, minlength=CALIBRATION_BINS)
    if len(np.unique(proba)) < 2:
        return None
    iso = IsotonicRegression(y_min=0.0, y_max=1.0, out_of_bounds="clip")
    iso.fit(proba, y_true)
    centres = (edges[:-1] + edges[1:]) / 2.0
    rates = np.asarray(iso.predict(centres), dtype=float)
    return {
        "bins": CALIBRATION_BINS,
        "counts": [int(c) for c in counts],
        "calibrated": [round(float(r), 6) for r in rates],
    }


def apply_calibration_table(proba: np.ndarray, table: dict) -> np.ndarray:
    """Apply the exported equal-width lookup exactly as TypeScript does."""
    calibrated = np.asarray(table["calibrated"], dtype=float)
    idx = np.minimum((np.clip(proba, 0.0, 1.0) * len(calibrated)).astype(int), len(calibrated) - 1)
    return calibrated[idx]


def calibrate_by_asset_class(
    proba: np.ndarray, symbols: pd.Series, calibration: dict
) -> np.ndarray:
    """Use the class table, default table, or raw score as the TS scorer does."""
    calibrated = np.asarray(proba, dtype=float).copy()
    classes = symbols.map(asset_class).to_numpy()
    for name in ("stable", "volatile"):
        mask = classes == name
        if not np.any(mask):
            continue
        table = calibration.get(name) or calibration.get("default")
        if table:
            calibrated[mask] = apply_calibration_table(proba[mask], table)
    return calibrated


def select_operating_thresholds(y_true: np.ndarray, calibrated: np.ndarray) -> dict:
    """Select useful medium/high cutoffs from validation data only.

    High favors precision (F0.5) while requiring a non-trivial alert group and
    at least 10% recall. Medium is the narrowest lower band that expands recall
    by roughly 20 points. The final test split never enters this selection.
    """
    y = np.asarray(y_true, dtype=int)
    scores = np.asarray(calibrated, dtype=float)
    valid = np.isfinite(scores)
    y, scores = y[valid], scores[valid]
    positives = int(y.sum())
    if len(y) == 0 or positives == 0:
        return {"medium": RISK_MEDIUM_THRESHOLD, "high": RISK_HIGH_THRESHOLD}

    min_alerts = max(10, int(np.ceil(len(y) * 0.01)))
    order = np.argsort(scores)
    sorted_scores = scores[order]
    # Each threshold admits a suffix of the sorted scores. Count positives
    # once so selecting a cutoff stays O(n log n) for uncalibrated scores.
    positive_suffix = np.cumsum(y[order][::-1])[::-1]
    threshold_starts = np.flatnonzero(
        np.r_[True, sorted_scores[1:] != sorted_scores[:-1]]
    )
    candidates = []
    for first in threshold_starts:
        threshold = float(sorted_scores[first])
        predicted = len(y) - first
        true_positive = int(positive_suffix[first])
        if predicted < min_alerts or true_positive == 0:
            continue
        precision = true_positive / predicted
        recall = true_positive / positives
        beta_sq = 0.25
        f05 = (
            (1 + beta_sq) * precision * recall / (beta_sq * precision + recall)
            if precision + recall > 0
            else 0.0
        )
        candidates.append(
            {
                "threshold": threshold,
                "precision": precision,
                "recall": recall,
                "f05": f05,
            }
        )
    eligible_high = [candidate for candidate in candidates if candidate["recall"] >= 0.10]
    if not eligible_high:
        return {"medium": RISK_MEDIUM_THRESHOLD, "high": RISK_HIGH_THRESHOLD}
    high = max(
        eligible_high,
        key=lambda candidate: (candidate["f05"], candidate["precision"], candidate["threshold"]),
    )
    lower = [candidate for candidate in candidates if candidate["threshold"] < high["threshold"]]
    target_recall = min(0.80, max(0.50, high["recall"] + 0.20))
    expanded = [candidate for candidate in lower if candidate["recall"] >= target_recall]
    if expanded:
        medium = max(expanded, key=lambda candidate: candidate["threshold"])["threshold"]
    elif lower:
        medium = max(lower, key=lambda candidate: candidate["threshold"])["threshold"]
    else:
        medium = max(0.01, high["threshold"] / 2)
    # A calibration table may legitimately contain 1.0, but an alert threshold
    # of exactly 1.0 is operationally brittle and is rejected by the deployment
    # gate. Keep the trainer and gate contract consistent.
    high_value = min(float(high["threshold"]), 0.999999)
    if high_value <= 0:
        return {"medium": RISK_MEDIUM_THRESHOLD, "high": RISK_HIGH_THRESHOLD}
    medium_value = min(float(medium), high_value - 0.000001)
    medium_value = max(0.000001, medium_value)
    thresholds = {
        "medium": round(medium_value, 6),
        "high": round(high_value, 6),
    }
    if not 0 < thresholds["medium"] < thresholds["high"] < 1:
        return {"medium": RISK_MEDIUM_THRESHOLD, "high": RISK_HIGH_THRESHOLD}
    return thresholds


def fetch_health_rows(base_url: str, service_key: str) -> pd.DataFrame:
    """Page through feed_health_snapshots (30-min Oracle Watch spine).

    Returns a per-(symbol, hour) aggregate of the v3 governance features, or an
    empty DataFrame when the table is empty/unreachable so training degrades to
    neutral-fill (graceful: the 30-min recorder may still be accumulating).
    """
    try:
        cutoff = (datetime.now(timezone.utc) - timedelta(weeks=LOOKBACK_WEEKS)).isoformat()
        url = base_url.rstrip("/") + "/rest/v1/feed_health_snapshots"
        select = "id,symbol,chain,evaluated_at,agreement,outlier_count,stale_count,avg_reputation,min_reputation"
        params = {
            "select": select,
            "evaluated_at": f"gte.{cutoff}",
            "order": "symbol,evaluated_at,id",
        }
        rows = fetch_offset_pages(url, service_key, params, "feed_health_snapshots")
        if not rows:
            return pd.DataFrame()
        health = pd.DataFrame(rows)
        # Train the global scorer from global Watch observations. Mixing global
        # and per-chain rows would count the same provider state several times.
        if "chain" in health.columns:
            health = health[health["chain"].isna()].copy()
        if health.empty:
            return pd.DataFrame()
        health["evaluated_at"] = pd.to_datetime(health["evaluated_at"], utc=True, format="mixed")
        health["snapshot_hour"] = health["evaluated_at"].dt.floor("h")
        for c in ("agreement", "outlier_count", "stale_count", "avg_reputation", "min_reputation"):
            health[c] = pd.to_numeric(health[c], errors="coerce")
        g = health.groupby(["symbol", "snapshot_hour"], sort=True)
        out = pd.DataFrame(
            {
                "agreement": g["agreement"].mean(),
                # Counts are instantaneous live features. Average the two
                # half-hour observations instead of doubling them with a sum.
                "outlier_count": g["outlier_count"].mean(),
                "stale_count": g["stale_count"].mean(),
                "avg_reputation": g["avg_reputation"].mean(),
                # Worst provider reputation across the whole hour (min of the
                # per-snapshot minima) — matches the live "min_reputation =
                # worst provider right now" semantics and errs conservative.
                "min_reputation": g["min_reputation"].min(),
            }
        ).reset_index()
        # Reputation values from the spine are 0-100 (reputation service scale);
        # normalize to [0,1] to match live inference.
        out["avg_reputation"] = out["avg_reputation"] / 100.0
        out["min_reputation"] = out["min_reputation"] / 100.0
        log(f"Fetched {len(out)} (symbol, hour) from feed_health_snapshots.")
        return out
    except Exception as exc:  # noqa: BLE001 - graceful degradation
        log(f"feed_health_snapshots unavailable ({exc}); using neutral v3 features.")
        return pd.DataFrame()


def build_hourly_frame(df: pd.DataFrame) -> pd.DataFrame:
    """Turn raw rows into one row per (symbol, hour) with all model features.

    Quality gate: a (symbol, hour) needs >= 2 successful providers to produce a
    meaningful cross-provider spread/deviation — single-provider rows are
    dropped before labeling so they neither train nor label on degenerate inputs.
    """
    # The source table is chain-aware, so a provider may have several rows for
    # the same symbol/hour. Global live inference gives every provider one vote;
    # collapse duplicates to the freshest provider observation before grouping.
    provider_rows = df.copy()
    provider_rows["_age_sort"] = provider_rows["data_age_seconds"].fillna(np.inf)
    provider_rows = (
        provider_rows.sort_values(["symbol", "snapshot_hour", "provider", "_age_sort"])
        .drop_duplicates(["symbol", "snapshot_hour", "provider"], keep="first")
        .drop(columns=["_age_sort"])
    )
    provider_rows["_effective_stale"] = (
        provider_rows["data_age_seconds"].ge(STALE_SECONDS)
        & provider_rows["deviation_pct"].abs().gt(STALE_DIVERGENCE_PCT)
    )
    g = provider_rows.groupby(["symbol", "snapshot_hour"], sort=True)
    hourly = pd.DataFrame(
        {
            "max_deviation_pct": g["deviation_pct"].apply(lambda s: s.abs().max()),
            "mean_deviation_pct": g["deviation_pct"].apply(lambda s: s.abs().mean()),
            "min_price": g["price"].min(),
            "max_price": g["price"].max(),
            "participant_count": g["price"].size(),
            "max_age": g["data_age_seconds"].max(),
            "stale_ratio": g["_effective_stale"].mean(),
            "consensus": g["price"].median(),
        }
    ).reset_index()
    midrange = (hourly["min_price"] + hourly["max_price"]) / 2.0
    hourly["cross_provider_spread_pct"] = np.where(
        midrange > 0, (hourly["max_price"] - hourly["min_price"]) / midrange * 100.0, 0.0
    )
    hourly["stale"] = (hourly["stale_ratio"] > 0).astype(int)
    # Quality gate: drop degenerate single-provider hours.
    hourly = hourly[hourly["participant_count"] >= 2].reset_index(drop=True)
    hourly = hourly.sort_values(["symbol", "snapshot_hour"]).reset_index(drop=True)

    # Temporal features use real hourly offsets. Reindexing prevents a gap from
    # silently turning T-12h into "T-1h". Baselines are prior-only and use the
    # sample standard deviation (ddof=1), exactly mirrored by the TS scorer.
    temporal = {
        "deviation_velocity_1h": pd.Series(0.0, index=hourly.index),
        "deviation_velocity_3h": pd.Series(0.0, index=hourly.index),
        "participant_count_delta_1h": pd.Series(0.0, index=hourly.index),
        "rolling_volatility_6h": pd.Series(0.0, index=hourly.index),
        "max_deviation_zscore_24h": pd.Series(0.0, index=hourly.index),
    }
    for _, sym in hourly.groupby("symbol", sort=False):
        indexed = sym.set_index("snapshot_hour")
        full_index = pd.date_range(indexed.index.min(), indexed.index.max(), freq="h", tz="UTC")
        full = indexed.reindex(full_index)
        dev = full["max_deviation_pct"]
        count = full["participant_count"]
        returns = full["consensus"].pct_change(fill_method=None)
        prior_mean = dev.shift(1).rolling(24, min_periods=3).mean()
        prior_std = dev.shift(1).rolling(24, min_periods=3).std(ddof=1).replace(0.0, np.nan)
        calculated = pd.DataFrame(
            {
                "deviation_velocity_1h": (dev - dev.shift(1)).fillna(0.0),
                "deviation_velocity_3h": (dev - dev.shift(3)).fillna(0.0),
                "participant_count_delta_1h": (count - count.shift(1)).fillna(0.0),
                "rolling_volatility_6h": (
                    returns.rolling(6, min_periods=2).std(ddof=1).fillna(0.0).clip(lower=0) * 100.0
                ),
                "max_deviation_zscore_24h": ((dev - prior_mean) / prior_std)
                .fillna(0.0)
                .clip(-10.0, 10.0),
            },
            index=full_index,
        )
        for name, target in temporal.items():
            target.loc[sym.index] = calculated.loc[sym["snapshot_hour"], name].to_numpy()
    for name, values in temporal.items():
        hourly[name] = values
    return hourly


def build_fine_event_frame(df: pd.DataFrame) -> pd.DataFrame:
    """Collapse raw 15-minute feed rows into incident observations.

    Only fields required for future Track-A labels are retained. Chain
    duplicates are collapsed to one provider vote exactly like the hourly
    feature builder, preventing a multi-chain provider from manufacturing a
    larger deviation count.
    """
    if df.empty:
        return pd.DataFrame()
    rows = df.copy()
    rows["snapshot_hour"] = rows["snapshot_ts"].dt.floor("15min")
    rows["_age_sort"] = rows["data_age_seconds"].fillna(np.inf)
    rows = (
        rows.sort_values(["symbol", "snapshot_hour", "provider", "_age_sort"])
        .drop_duplicates(["symbol", "snapshot_hour", "provider"], keep="first")
        .drop(columns=["_age_sort"])
    )
    g = rows.groupby(["symbol", "snapshot_hour"], sort=True)
    fine = pd.DataFrame(
        {
            "consensus": g["price"].median(),
            "max_deviation_pct": g["deviation_pct"].apply(lambda s: s.abs().max()),
            "participant_count": g["price"].size(),
        }
    ).reset_index()
    return fine[fine["participant_count"] >= 2].reset_index(drop=True)


def label_from_fine_events(hourly: pd.DataFrame, fine: pd.DataFrame, hours: int):
    """Find Track-A onsets between hourly feature observations.

    Returns nullable label + price/deviation flags. A fine observation may add
    a missed positive, but a missing fine window never turns an hourly negative
    into a negative or otherwise fabricates coverage.
    """
    labels = pd.Series(pd.NA, index=hourly.index, dtype="Int64")
    ev_price = pd.Series(0, index=hourly.index, dtype=int)
    ev_dev = pd.Series(0, index=hourly.index, dtype=int)
    if fine.empty:
        return labels, ev_price, ev_dev

    horizon = pd.Timedelta(hours=hours)
    fine_by_symbol = {
        symbol: grp.sort_values("snapshot_hour") for symbol, grp in fine.groupby("symbol")
    }
    for symbol, base_group in hourly.groupby("symbol", sort=False):
        future = fine_by_symbol.get(symbol)
        if future is None or future.empty:
            continue
        future_times = pd.DatetimeIndex(future["snapshot_hour"])
        future_consensus = future["consensus"].astype(float).to_numpy()
        future_deviation = future["max_deviation_pct"].abs().astype(float).to_numpy()
        for idx, row in base_group.iterrows():
            # The hourly feature builder already applies the onset-state gate;
            # mirror it here for the fine label source.
            if (
                float(row["max_deviation_pct"]) >= DEVIATION_PCT
                or float(row.get("oracle_vs_market_deviation_pct", 0.0)) >= MARKET_DIVERGENCE_PCT
            ):
                continue
            start = row["snapshot_hour"]
            end = start + horizon
            # The index is sorted above; binary bounds preserve (start, end]
            # without scanning every fine observation for each hourly row.
            left = future_times.searchsorted(start, side="right")
            right = future_times.searchsorted(end, side="right")
            if left >= right or float(row["consensus"]) <= 0:
                continue
            move = (
                np.abs(future_consensus[left:right] - float(row["consensus"]))
                / float(row["consensus"])
                * 100.0
            )
            is_price = bool(np.max(move) >= PRICE_MOVE_PCT)
            is_dev = bool(np.max(future_deviation[left:right]) >= DEVIATION_PCT)
            if is_price or is_dev:
                labels.loc[idx] = 1
                ev_price.loc[idx] = int(is_price)
                ev_dev.loc[idx] = int(is_dev)
            elif future_times[right - 1] >= end:
                labels.loc[idx] = 0
    return labels, ev_price, ev_dev


def label_for_horizon(hourly: pd.DataFrame, hours: int):
    """Compute the abnormal-event label for a given prediction horizon.

    Label spec v2 (LABEL_SPEC_VERSION = 2): abnormal = Track A (consensus
    moves >= PRICE_MOVE_PCT OR cross-oracle max deviation spikes >=
    DEVIATION_PCT) OR Track B (oracle-vs-market divergence >=
    MARKET_DIVERGENCE_PCT) within the next `hours` hours. Mirrors
    safetyOutcomeService OUTCOME_THRESHOLDS (incl. marketDivergencePct).

    Returns (labels, ev_price, ev_dev, ev_div): the label series plus one
    per-row event-type flag series each, so training metrics can report how
    many positives each track contributed (a row may trigger several).
    """
    # Nullable labels are essential: a row near the end of the dataset has not
    # had H hours in which to realize an outcome and must not become a false
    # negative merely because the future has not happened yet.
    labels = pd.Series(pd.NA, index=hourly.index, dtype="Int64")
    ev_price = pd.Series(0, index=hourly.index, dtype=int)
    ev_dev = pd.Series(0, index=hourly.index, dtype=int)
    ev_div = pd.Series(0, index=hourly.index, dtype=int)
    has_div = "oracle_vs_market_deviation_pct" in hourly.columns
    horizon = pd.Timedelta(hours=hours)
    for _, grp in hourly.groupby("symbol", sort=False):
        grp = grp.sort_values("snapshot_hour")
        idx = grp.index
        times = pd.DatetimeIndex(grp["snapshot_hour"])
        consensus = grp["consensus"].astype(float).values
        max_dev = grp["max_deviation_pct"].abs().values
        div = (
            grp["oracle_vs_market_deviation_pct"].abs().values
            if has_div
            else np.zeros(len(grp))
        )
        n = len(grp)
        for i in range(n):
            # The rule engine already handles an abnormal state at T. Training
            # those rows would reward the model for detecting an incident that
            # has already happened and inflate "forward-looking" skill through
            # persistence. Learn onset risk from currently-normal states only.
            if max_dev[i] >= DEVIATION_PCT or div[i] >= MARKET_DIVERGENCE_PCT:
                continue
            window_end = times[i] + horizon
            left = times.searchsorted(times[i], side="right")
            right = times.searchsorted(window_end, side="right")
            if left >= right:
                continue
            baseline = consensus[i]
            if baseline <= 0:
                continue
            future_cons = consensus[left:right]
            max_move = np.abs(future_cons - baseline).max() / baseline * 100.0
            max_dev_future = float(np.max(max_dev[left:right]))
            max_div_future = float(np.max(div[left:right]))
            is_price = max_move >= PRICE_MOVE_PCT
            is_dev = max_dev_future >= DEVIATION_PCT
            is_div = max_div_future >= MARKET_DIVERGENCE_PCT
            if is_price or is_dev or is_div:
                labels.loc[idx[i]] = 1
                ev_price.loc[idx[i]] = int(is_price)
                ev_dev.loc[idx[i]] = int(is_dev)
                ev_div.loc[idx[i]] = int(is_div)
            elif times[right - 1] >= window_end:
                # A negative is valid only when the observation reaches the end
                # of the requested wall-clock horizon. Partial windows remain NA.
                labels.loc[idx[i]] = 0
    return labels, ev_price, ev_dev, ev_div


def fetch_market_reference_rows(base_url: str, service_key: str) -> pd.DataFrame:
    """Page through the market_reference_hourly rollup view (external truth layer).

    Returns per-(symbol, hour) median CEX reference price. An empty view is
    valid, but an unreadable view must stop the run: treating a fetch failure
    as zero market divergence would change the label population silently.
    """
    try:
        cutoff = (datetime.now(timezone.utc) - timedelta(weeks=LOOKBACK_WEEKS)).isoformat()
        url = base_url.rstrip("/") + "/rest/v1/market_reference_hourly"
        select = (
            "symbol,ref_hour,ref_price,exchange_count,cross_exchange_spread_pct,"
            "median_bid_ask_spread_pct,median_volume"
        )
        params = {
            "select": select,
            "ref_hour": f"gte.{cutoff}",
            "order": "symbol,ref_hour",
        }
        rows = fetch_offset_pages(url, service_key, params, "market_reference_hourly")
        if not rows:
            return pd.DataFrame()
        ref = pd.DataFrame(rows)
        ref["snapshot_hour"] = pd.to_datetime(ref["ref_hour"], utc=True, format="mixed")
        ref["ref_price"] = pd.to_numeric(ref["ref_price"], errors="coerce")
        for col in (
            "exchange_count",
            "cross_exchange_spread_pct",
            "median_bid_ask_spread_pct",
            "median_volume",
        ):
            ref[col] = pd.to_numeric(ref[col], errors="coerce")
        ref = ref.dropna(subset=["ref_price"])
        ref = ref[ref["ref_price"] > 0]
        log(f"Fetched {len(ref)} (symbol, hour) from market_reference_hourly.")
        return ref[
            [
                "symbol",
                "snapshot_hour",
                "ref_price",
                "exchange_count",
                "cross_exchange_spread_pct",
                "median_bid_ask_spread_pct",
                "median_volume",
            ]
        ]
    except Exception as exc:
        raise RuntimeError("market_reference_hourly unavailable; cannot train comparable labels") from exc


def build_dataset(
    df: pd.DataFrame,
    health_df: pd.DataFrame | None = None,
    ref_df: pd.DataFrame | None = None,
    fine_event_df: pd.DataFrame | None = None,
) -> pd.DataFrame:
    """Build the feature matrix + per-horizon labels, one row per (symbol, hour)."""
    hourly = build_hourly_frame(df)
    # Attach the v3 governance features from the 30-min spine (per symbol,hour),
    # neutral-filling hours that pre-date or lack spine coverage. When the spine
    # is empty/unreachable (no merge above) the columns don't exist yet — create
    # them at the neutral value so training still runs (graceful degradation).
    if health_df is not None and not health_df.empty:
        hourly = hourly.merge(health_df, on=["symbol", "snapshot_hour"], how="left")
    for col, neutral in V3_NEUTRAL.items():
        if col not in hourly.columns:
            hourly[col] = neutral
        else:
            hourly[col] = hourly[col].fillna(neutral)
    # Attach the external-truth feature (v4) from the CEX market-reference
    # layer. |consensus - ref| / ref * 100, neutral 0 when no reference row
    # exists for that (symbol, hour) — fail-closed, never an estimated fill.
    if ref_df is not None and not ref_df.empty:
        hourly = hourly.merge(ref_df, on=["symbol", "snapshot_hour"], how="left")
    if "ref_price" not in hourly.columns:
        hourly["ref_price"] = np.nan
    has_ref = hourly["ref_price"].notna() & (hourly["ref_price"] > 0) & (hourly["consensus"] > 0)
    hourly["oracle_vs_market_deviation_pct"] = np.where(
        has_ref,
        (hourly["consensus"] - hourly["ref_price"]).abs() / hourly["ref_price"] * 100.0,
        0.0,
    )
    hourly["market_reference_available"] = has_ref.astype(int)
    def market_numeric(name: str) -> pd.Series:
        values = hourly[name] if name in hourly.columns else pd.Series(0.0, index=hourly.index)
        return pd.to_numeric(values, errors="coerce").fillna(0).clip(lower=0)

    hourly["market_exchange_count"] = (
        market_numeric("exchange_count")
    )
    hourly["market_cross_exchange_spread_pct"] = (
        market_numeric("cross_exchange_spread_pct")
    )
    hourly["market_bid_ask_spread_pct"] = (
        market_numeric("median_bid_ask_spread_pct")
    )
    volume = market_numeric("median_volume")
    hourly["market_log_volume"] = np.log1p(volume)
    # Attach horizon labels (label spec v2: Track A OR Track B) + per-event-type
    # flags so metrics can report how many positives each track contributed.
    for h in HORIZONS:
        labels, ev_price, ev_dev, ev_div = label_for_horizon(hourly, h)
        if fine_event_df is not None and not fine_event_df.empty:
            fine_labels, fine_price, fine_dev = label_from_fine_events(hourly, fine_event_df, h)
            # Fine data may add an incident missed between hourly samples. It
            # never overwrites a valid hourly/market negative when fine coverage
            # is missing, and never removes a Track-B positive.
            fine_positive = fine_labels.eq(1).fillna(False)
            labels.loc[fine_positive] = 1
            ev_price = np.maximum(ev_price, fine_price)
            ev_dev = np.maximum(ev_dev, fine_dev)
        hourly[f"label_{h}h"] = labels
        hourly[f"ev_price_{h}h"] = ev_price
        hourly[f"ev_dev_{h}h"] = ev_dev
        hourly[f"ev_div_{h}h"] = ev_div
    # Keep symbol for per-asset-class calibration at train time.
    out = hourly[
        ["symbol"]
        + FEATURE_NAMES
        + [f"label_{h}h" for h in HORIZONS]
        + [f"ev_{t}_{h}h" for t in ("price", "dev", "div") for h in HORIZONS]
        + ["snapshot_hour"]
    ].copy()
    return out


def build_flywheel_frame(rows: pd.DataFrame) -> pd.DataFrame:
    """Validate exact live feature vectors and shape them like mined examples."""
    output = []
    for _, row in rows.iterrows():
        vector = row.get("ml_feature_vector")
        if not isinstance(vector, dict) or any(name not in vector for name in FEATURE_NAMES):
            continue
        try:
            features = {name: float(vector[name]) for name in FEATURE_NAMES}
        except (TypeError, ValueError):
            continue
        if not all(np.isfinite(value) for value in features.values()):
            continue
        # Mined examples predict incident onset from a currently-normal state.
        # Apply the same gate to live checks before they can replace a mined row.
        if (
            features["max_deviation_pct"] >= DEVIATION_PCT
            or features["oracle_vs_market_deviation_pct"] >= MARKET_DIVERGENCE_PCT
        ):
            continue
        created_at = row.get("created_at")
        if pd.isna(created_at):
            continue
        shaped = {
            "symbol": str(row.get("asset", "")).upper(),
            "snapshot_hour": pd.Timestamp(created_at),
            **features,
        }
        if not shaped["symbol"]:
            continue
        for hours in HORIZONS:
            outcome = row.get(f"outcome_{hours}h")
            outcome = outcome if isinstance(outcome, dict) else {}
            label = row.get(f"outcome_label_{hours}h")
            if outcome.get("methodVersion") != OUTCOME_METHOD_VERSION:
                label = pd.NA
            shaped[f"label_{hours}h"] = pd.NA if pd.isna(label) else int(bool(label))
            shaped[f"ev_price_{hours}h"] = int(
                float(outcome.get("maxPriceMovePct") or 0) >= PRICE_MOVE_PCT
            )
            shaped[f"ev_dev_{hours}h"] = int(
                float(outcome.get("maxDeviationPct") or 0) >= DEVIATION_PCT
            )
            shaped[f"ev_div_{hours}h"] = int(
                float(outcome.get("maxMarketDivergencePct") or 0) >= MARKET_DIVERGENCE_PCT
            )
        if any(pd.notna(shaped[f"label_{hours}h"]) for hours in HORIZONS):
            output.append(shaped)

    columns = (
        ["symbol"]
        + FEATURE_NAMES
        + [f"label_{h}h" for h in HORIZONS]
        + [f"ev_{kind}_{h}h" for kind in ("price", "dev", "div") for h in HORIZONS]
        + ["snapshot_hour"]
    )
    if not output:
        return pd.DataFrame(columns=columns)
    frame = pd.DataFrame(output)
    # One live observation per asset-hour bounds retries/bots/popular assets.
    frame["_bucket"] = frame["snapshot_hour"].dt.floor("h")
    frame = (
        frame.sort_values("snapshot_hour")
        .drop_duplicates(["symbol", "_bucket"], keep="last")
        .drop(columns="_bucket")
    )
    return frame[columns].reset_index(drop=True)


def merge_flywheel_examples(mined: pd.DataFrame, flywheel: pd.DataFrame) -> pd.DataFrame:
    """Prefer one real live-check example over the mined row for an asset-hour."""
    if flywheel.empty:
        return mined
    mined_rows = mined.copy()
    live_rows = flywheel.copy()
    mined_rows["_bucket"] = mined_rows["snapshot_hour"].dt.floor("h")
    live_rows["_bucket"] = live_rows["snapshot_hour"].dt.floor("h")
    live_keys = set(zip(live_rows["symbol"], live_rows["_bucket"]))
    keep = [
        (symbol, bucket) not in live_keys
        for symbol, bucket in zip(mined_rows["symbol"], mined_rows["_bucket"])
    ]
    mined_rows = mined_rows.loc[keep].drop(columns="_bucket")
    live_rows = live_rows.drop(columns="_bucket")
    return pd.concat([mined_rows, live_rows], ignore_index=True).sort_values("snapshot_hour")


def lost_market_reference_coverage(data: pd.DataFrame, incumbent_horizons: dict) -> bool:
    """Detect a total reference outage relative to a deployed Track-B model."""
    incumbent_used_reference = any(
        horizon and horizon.get("metrics", {}).get("n_pos_divergence", 0) > 0
        for horizon in incumbent_horizons.values()
    )
    return bool(incumbent_used_reference and not data["market_reference_available"].eq(1).any())


def _split_index(split) -> int:
    """XGBoost JSON dump emits feature names like 'f0' (or column names). Coerce to index."""
    if isinstance(split, int):
        return split
    s = str(split)
    if s.startswith("f") and s[1:].isdigit():
        return int(s[1:])
    if s in FEATURE_NAMES:
        return FEATURE_NAMES.index(s)
    return int(s)


def flatten_tree(node: dict) -> list:
    """Flatten one XGBoost JSON-dump tree into a node list keyed by nodeid."""
    nodes = []

    def walk(n):
        if "leaf" in n:
            nodes.append({"nodeid": n["nodeid"], "leaf": float(n["leaf"])})
        else:
            nodes.append(
                {
                    "nodeid": n["nodeid"],
                    "split": _split_index(n["split"]),
                    "threshold": float(n["split_condition"]),
                    "yes": int(n["yes"]),
                    "no": int(n["no"]),
                }
            )
            for c in n.get("children", []):
                walk(c)

    walk(node)
    return nodes


def write_null_model(reason: str) -> int:
    os.makedirs(os.path.dirname(MODEL_PATH), exist_ok=True)
    with open(MODEL_PATH, "w") as f:
        json.dump(
            {
                "version": 2,
                "active": False,
                "trainedAt": datetime.now(timezone.utc).isoformat(),
                "inactiveReason": reason,
                "featureSchemaVersion": FEATURE_SCHEMA_VERSION,
                "labelSpecVersion": LABEL_SPEC_VERSION,
                "evaluationSpecVersion": EVALUATION_SPEC_VERSION,
                "trainingPopulation": "currently_normal_at_prediction_time",
                "featureNames": FEATURE_NAMES,
                "neutralFill": NEUTRAL_FILL,
                "horizons": {},
                "metrics": {},
            },
            f,
            indent=2,
        )
    log(f"Wrote null model (inactive: {reason}).")
    return 0


def write_processed_watermark(watermark: str) -> None:
    """Atomically record a source window after it has been evaluated.

    The workflow only saves this runner-local state after the regression gate
    has safely retained or accepted the candidate. Keeping it on the
    insufficient-support path avoids reprocessing an unchanged window without
    advancing the cache when a later validation step fails.
    """
    state_dir = os.path.dirname(WATERMARK_PATH) or "."
    os.makedirs(state_dir, exist_ok=True)
    temporary_path = f"{WATERMARK_PATH}.tmp"
    try:
        with open(temporary_path, "w", encoding="utf-8") as state_file:
            json.dump(
                {
                    "watermark": watermark,
                    "processedAt": datetime.now(timezone.utc).isoformat(),
                },
                state_file,
                indent=2,
            )
            state_file.write("\n")
            state_file.flush()
            os.fsync(state_file.fileno())
        os.replace(temporary_path, WATERMARK_PATH)
    finally:
        if os.path.exists(temporary_path):
            os.unlink(temporary_path)


def score_exported_horizon(horizon: dict, frame: pd.DataFrame) -> np.ndarray:
    """Score a committed JSON horizon on a current evaluation frame.

    This mirrors the dependency-free TypeScript tree walker, including its
    float32 split comparisons. Feature vectors are aligned by name so an older
    incumbent can be evaluated fairly after a feature-schema expansion.
    """
    feature_names = horizon.get("featureNames") or FEATURE_NAMES
    neutral_fill = horizon.get("neutralFill") or {}
    columns = []
    for name in feature_names:
        fill = float(neutral_fill.get(name, 0.0))
        if name in frame.columns:
            values = pd.to_numeric(frame[name], errors="coerce").fillna(fill).to_numpy(dtype=float)
        else:
            values = np.full(len(frame), fill, dtype=float)
        columns.append(values)
    matrix = np.column_stack(columns) if columns else np.empty((len(frame), 0), dtype=float)

    raw = np.zeros(len(frame), dtype=float)
    for tree in horizon.get("trees") or []:
        by_id = {int(node["nodeid"]): node for node in tree}
        for row_index, features in enumerate(matrix):
            node = by_id.get(0)
            while node is not None and "leaf" not in node:
                split = int(node["split"])
                value = np.float32(features[split] if split < len(features) else 0.0)
                threshold = np.float32(node["threshold"])
                node = by_id.get(int(node["yes"] if value < threshold else node["no"]))
            if node is not None:
                raw[row_index] += float(node.get("leaf", 0.0))

    base_score = float(horizon.get("baseScore", 0.5))
    base_score = min(max(base_score, 1e-12), 1 - 1e-12)
    logits = raw + np.log(base_score / (1.0 - base_score))
    probabilities = np.empty_like(logits)
    positive = logits >= 0
    probabilities[positive] = 1.0 / (1.0 + np.exp(-logits[positive]))
    exp_logits = np.exp(logits[~positive])
    probabilities[~positive] = exp_logits / (1.0 + exp_logits)
    return probabilities


def evaluate_exported_horizon(horizon: dict, test: pd.DataFrame, label_col: str) -> dict:
    """Evaluate an incumbent exported model on the candidate's current test set."""
    y_true = test[label_col].to_numpy(dtype=int)
    raw = score_exported_horizon(horizon, test)
    calibrated = calibrate_by_asset_class(raw, test["symbol"], horizon.get("calibration") or {})
    return {
        "auc": float(roc_auc_score(y_true, raw)),
        "average_precision": float(average_precision_score(y_true, raw)),
        "brier_raw": float(brier_score_loss(y_true, raw)),
        "brier_calibrated": float(brier_score_loss(y_true, calibrated)),
    }


def has_evaluation_support(frame: pd.DataFrame, label_col: str) -> bool:
    positives = int(frame[label_col].sum())
    return (
        positives >= MIN_EVALUATION_POSITIVES
        and len(frame) - positives >= MIN_EVALUATION_NEGATIVES
    )


def count_positive_episodes(frame: pd.DataFrame, label_col: str, hours: int) -> int:
    """Count separate asset incidents rather than overlapping positive rows."""
    positive = frame.loc[frame[label_col].eq(1), ["symbol", "snapshot_hour"]]
    episodes = 0
    for _, group in positive.groupby("symbol"):
        gaps = group["snapshot_hour"].sort_values().diff()
        episodes += int(gaps.isna().sum() + gaps.gt(pd.Timedelta(hours=hours)).sum())
    return episodes


def split_horizon_data(
    data: pd.DataFrame, hours: int
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """Build the trainer's purged time splits for both training and reporting."""
    label_col = f"label_{hours}h"
    sub = data[data[label_col].notna()].sort_values("snapshot_hour").reset_index(drop=True)
    if sub.empty:
        return sub, sub, sub
    val_time = sub["snapshot_hour"].quantile(0.70)
    test_time = sub["snapshot_hour"].quantile(0.85)
    train = sub[sub["snapshot_hour"] < val_time - pd.Timedelta(hours=hours)]
    validation = sub[
        (sub["snapshot_hour"] >= val_time)
        & (sub["snapshot_hour"] < test_time - pd.Timedelta(hours=hours))
    ]
    test = sub[sub["snapshot_hour"] >= test_time]
    return train, validation, test


def summarize_horizon_split(frame: pd.DataFrame, hours: int) -> dict:
    """Report support and event mix for one exact horizon split."""
    label_col = f"label_{hours}h"
    positives = int(frame[label_col].sum()) if not frame.empty else 0
    return {
        "rows": int(len(frame)),
        "start": frame["snapshot_hour"].min().isoformat() if not frame.empty else None,
        "end": frame["snapshot_hour"].max().isoformat() if not frame.empty else None,
        "positiveRows": positives,
        "negativeRows": int(len(frame) - positives),
        "positiveEpisodes": count_positive_episodes(frame, label_col, hours),
        "marketReferenceRows": int(frame["market_reference_available"].sum())
        if not frame.empty
        else 0,
        "priceEvents": int(frame[f"ev_price_{hours}h"].sum()) if not frame.empty else 0,
        "deviationEvents": int(frame[f"ev_dev_{hours}h"].sum()) if not frame.empty else 0,
        "divergenceEvents": int(frame[f"ev_div_{hours}h"].sum()) if not frame.empty else 0,
    }


def horizon_split_diagnostics(data: pd.DataFrame, hours: int) -> dict:
    """Return current split support, including horizons that cannot be trained."""
    label_col = f"label_{hours}h"
    train, validation, test = split_horizon_data(data, hours)
    return {
        "train": summarize_horizon_split(train, hours),
        "validation": summarize_horizon_split(validation, hours),
        "test": summarize_horizon_split(test, hours),
        "overallPositiveRows": int(data[label_col].sum()),
        "overallDivergenceEvents": int(data[f"ev_div_{hours}h"].sum()),
    }


def walk_forward_folds(
    train: pd.DataFrame, label_col: str, hours: int
) -> list[tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]]:
    """Keep early stopping and candidate scoring in separate forward windows."""
    gap = pd.Timedelta(hours=hours)
    folds = []
    for start_fraction, end_fraction in SELECTION_FOLD_WINDOWS:
        start = train["snapshot_hour"].quantile(start_fraction)
        earlier = train[train["snapshot_hour"] < start - gap]
        stop_start = earlier["snapshot_hour"].quantile(0.8)
        fold_train = earlier[earlier["snapshot_hour"] < stop_start - gap]
        fold_stop = earlier[earlier["snapshot_hour"] >= stop_start]
        fold_evaluation = train[train["snapshot_hour"] >= start]
        if end_fraction < 1:
            end = train["snapshot_hour"].quantile(end_fraction)
            fold_evaluation = fold_evaluation[fold_evaluation["snapshot_hour"] < end]
        if all(
            has_evaluation_support(window, label_col)
            for window in (fold_train, fold_stop, fold_evaluation)
        ):
            folds.append((fold_train, fold_stop, fold_evaluation))
    return folds


def split_validation_windows(
    validation: pd.DataFrame, hours: int
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Fit calibration before learning alert thresholds, with a label-horizon gap."""
    start = validation["snapshot_hour"].quantile(0.5)
    gap = pd.Timedelta(hours=hours)
    calibration = validation[validation["snapshot_hour"] < start - gap]
    operating = validation[validation["snapshot_hour"] >= start]
    return calibration, operating


def average_precision_skill(labels: np.ndarray, probabilities: np.ndarray) -> float:
    """Score a fold above its own positive-prevalence baseline."""
    prevalence = float(np.mean(labels))
    ap = float(average_precision_score(labels, probabilities))
    return (ap - prevalence) / (1.0 - prevalence)


def train_horizon(
    data: pd.DataFrame,
    hours: int,
    incumbent_horizon: dict | None = None,
) -> dict | None:
    """Train one XGBoost model for a single prediction horizon.

    Returns the horizon's JSON payload (trees, metrics, verification samples),
    or None when there are too few positives to train reliably.
    """
    label_col = f"label_{hours}h"
    n_pos = int(data[label_col].sum())
    if n_pos < MIN_POSITIVES:
        log(f"[{hours}h] skipped — only {n_pos} positives (< {MIN_POSITIVES}).")
        return None

    # The outer test window is untouched until final reporting and promotion.
    # Inner forward folds select the candidate inside train; the later
    # validation window is reserved for calibration and alert thresholds.
    train, validation, test = split_horizon_data(data, hours)
    if len(train) < 50 or len(validation) < 20 or len(test) < 20:
        log(
            f"[{hours}h] skipped — time split too small "
            f"(train={len(train)}, validation={len(validation)}, test={len(test)})."
        )
        return None
    X_tr, y_tr = train[FEATURE_NAMES].to_numpy(dtype=float), train[label_col].to_numpy(dtype=int)
    X_val, y_val = (
        validation[FEATURE_NAMES].to_numpy(dtype=float),
        validation[label_col].to_numpy(dtype=int),
    )
    X_te, y_te = test[FEATURE_NAMES].to_numpy(dtype=float), test[label_col].to_numpy(dtype=int)
    if any(len(np.unique(y)) < 2 for y in (y_tr, y_val, y_te)):
        log(f"[{hours}h] skipped — train/validation/test must each contain both classes.")
        return None
    for split_name, labels in (("train", y_tr), ("validation", y_val), ("test", y_te)):
        positives = int(labels.sum())
        negatives = int(len(labels) - positives)
        if positives < MIN_EVALUATION_POSITIVES or negatives < MIN_EVALUATION_NEGATIVES:
            log(
                f"[{hours}h] skipped — {split_name} support is too small "
                f"(positive={positives}, negative={negatives}; require at least "
                f"{MIN_EVALUATION_POSITIVES}/{MIN_EVALUATION_NEGATIVES})."
            )
            return None
    calibration_window, operating_window = split_validation_windows(validation, hours)
    if not has_evaluation_support(calibration_window, label_col) or not has_evaluation_support(
        operating_window, label_col
    ):
        log(
            f"[{hours}h] skipped — calibration/threshold windows have too few examples "
            f"(positive={int(calibration_window[label_col].sum())}/"
            f"{int(operating_window[label_col].sum())}; require at least "
            f"{MIN_EVALUATION_POSITIVES} positives each)."
        )
        return None
    folds = walk_forward_folds(train, label_col, hours)
    if len(folds) < MIN_SELECTION_FOLDS:
        log(
            f"[{hours}h] skipped — only {len(folds)} supported walk-forward folds "
            f"(< {MIN_SELECTION_FOLDS})."
        )
        return None
    fold_support = []
    for number, (fold_train, fold_stop, fold_evaluation) in enumerate(folds, start=1):
        support = {
            "fitPositive": int(fold_train[label_col].sum()),
            "stopPositive": int(fold_stop[label_col].sum()),
            "scorePositive": int(fold_evaluation[label_col].sum()),
            "scoreEpisodes": count_positive_episodes(fold_evaluation, label_col, hours),
            "scoreRows": int(len(fold_evaluation)),
        }
        fold_support.append(support)
        log(f"[{hours}h] forward fold {number} support: {support}")
    log(
        f"[{hours}h] Train: {len(train)} ({int(y_tr.sum())} pos) | "
        f"Validation: {len(validation)} ({int(y_val.sum())} pos) | "
        f"Test: {len(test)} ({int(y_te.sum())} pos) | purged {hours}h at boundaries"
    )
    for split_name, split in (("train", train), ("validation", validation), ("test", test)):
        positive = int(split[label_col].sum())
        reference = int(split["market_reference_available"].sum())
        log(
            f"[{hours}h] {split_name} prevalence={positive / len(split):.4%}, "
            f"positive episodes={count_positive_episodes(split, label_col, hours)}, "
            f"market reference={reference / len(split):.2%}, "
            f"price/deviation/divergence events="
            f"{int(split[f'ev_price_{hours}h'].sum())}/"
            f"{int(split[f'ev_dev_{hours}h'].sum())}/"
            f"{int(split[f'ev_div_{hours}h'].sum())}"
        )
        for class_name in ("stable", "volatile"):
            subset = split[split["symbol"].map(asset_class) == class_name]
            if not subset.empty:
                log(
                    f"[{hours}h] {split_name}/{class_name}: "
                    f"positive={int(subset[label_col].sum())}/{len(subset)}, "
                    f"market reference={int(subset['market_reference_available'].sum())}/{len(subset)}"
                )

    pos_tr = int(y_tr.sum())
    neg_tr = len(y_tr) - pos_tr
    common_params = dict(XGB_PARAMS)
    common_params["scale_pos_weight"] = neg_tr / pos_tr
    log(
        f"[{hours}h] scale_pos_weight = {common_params.get('scale_pos_weight'):.3f} "
        f"(neg={neg_tr}, pos={pos_tr})"
    )

    best_candidate = None
    best_selection_skill = float("-inf")
    best_iterations = []
    best_fold_scores = []
    selection_scores = {}
    for candidate in XGB_CANDIDATES:
        fold_scores = []
        fold_iterations = []
        for fold_train, fold_stop, fold_evaluation in folds:
            fold_y_train = fold_train[label_col].to_numpy(dtype=int)
            fold_y_stop = fold_stop[label_col].to_numpy(dtype=int)
            fold_y_evaluation = fold_evaluation[label_col].to_numpy(dtype=int)
            fold_params = {
                **common_params,
                **{key: value for key, value in candidate.items() if key != "name"},
                "scale_pos_weight": (len(fold_y_train) - int(fold_y_train.sum()))
                / int(fold_y_train.sum()),
            }
            fitted = xgb.XGBClassifier(**fold_params)
            fitted.fit(
                fold_train[FEATURE_NAMES].to_numpy(dtype=float),
                fold_y_train,
                eval_set=[(fold_stop[FEATURE_NAMES].to_numpy(dtype=float), fold_y_stop)],
                verbose=False,
            )
            probabilities = fitted.predict_proba(
                fold_evaluation[FEATURE_NAMES].to_numpy(dtype=float)
            )[:, 1]
            fold_scores.append(average_precision_skill(fold_y_evaluation, probabilities))
            fold_iterations.append(int(fitted.best_iteration) + 1)
        selection_skill = float(np.mean(fold_scores))
        selection_scores[candidate["name"]] = [round(score, 6) for score in fold_scores]
        log(
            f"[{hours}h] candidate={candidate['name']} forward AP skill={selection_skill:.4f} "
            f"folds={selection_scores[candidate['name']]} trees={fold_iterations}"
        )
        if selection_skill > best_selection_skill:
            best_candidate = candidate["name"]
            best_selection_skill = selection_skill
            best_iterations = fold_iterations
            best_fold_scores = fold_scores

    assert best_candidate is not None
    if sum(score > 0 for score in best_fold_scores) < MIN_SELECTION_FOLDS:
        log(
            f"[{hours}h] skipped — selected model does not beat the prevalence "
            f"baseline in at least {MIN_SELECTION_FOLDS} forward folds."
        )
        return None
    selected = next(candidate for candidate in XGB_CANDIDATES if candidate["name"] == best_candidate)
    selected_trees = int(np.median(best_iterations))
    final_params = {
        **common_params,
        **{key: value for key, value in selected.items() if key != "name"},
        "n_estimators": selected_trees,
        "early_stopping_rounds": None,
    }
    model = xgb.XGBClassifier(**final_params)
    model.fit(X_tr, y_tr, verbose=False)
    booster = model.get_booster()
    proba_val = model.predict_proba(X_val)[:, 1]
    validation_ap = float(average_precision_score(y_val, proba_val))
    proba_te = model.predict_proba(X_te)[:, 1]

    metrics = {
        "n_train": int(len(train)),
        "n_validation": int(len(validation)),
        "n_test": int(len(test)),
        "n_positive_train": int(y_tr.sum()),
        "n_positive_validation": int(y_val.sum()),
        "n_positive_test": int(y_te.sum()),
        "n_positive_episodes_train": count_positive_episodes(train, label_col, hours),
        "n_positive_episodes_validation": count_positive_episodes(validation, label_col, hours),
        "n_positive_episodes_test": count_positive_episodes(test, label_col, hours),
        "n_calibration": int(len(calibration_window)),
        "n_threshold": int(len(operating_window)),
        "n_positive_calibration": int(calibration_window[label_col].sum()),
        "n_positive_threshold": int(operating_window[label_col].sum()),
        "n_positive_episodes_calibration": count_positive_episodes(
            calibration_window, label_col, hours
        ),
        "n_positive_episodes_threshold": count_positive_episodes(
            operating_window, label_col, hours
        ),
        "n_market_reference_train": int(train["market_reference_available"].sum()),
        "n_market_reference_validation": int(validation["market_reference_available"].sum()),
        "n_market_reference_test": int(test["market_reference_available"].sum()),
        # Label-spec-v2 event-type breakdown (train split): how many positives
        # each track contributed. A row may trigger several — buckets overlap.
        "n_pos_price": int(train[f"ev_price_{hours}h"].sum()),
        "n_pos_deviation": int(train[f"ev_dev_{hours}h"].sum()),
        "n_pos_divergence": int(train[f"ev_div_{hours}h"].sum()),
        "n_pos_divergence_validation": int(validation[f"ev_div_{hours}h"].sum()),
        "n_pos_divergence_test": int(test[f"ev_div_{hours}h"].sum()),
        "selected_candidate": best_candidate,
        "selection_mean_ap_skill": best_selection_skill,
        "selection_fold_ap_skills": selection_scores,
        "selection_fold_support": fold_support,
        # Descriptive only: this later period never selects the model family.
        "validation_average_precision": validation_ap,
        "selected_tree_count": selected_trees,
        # Kept for consumers that expect a zero-based exported last-tree index.
        "best_iteration": selected_trees - 1,
    }
    try:
        metrics["auc"] = float(roc_auc_score(y_te, proba_te)) if len(set(y_te)) > 1 else None
        metrics["average_precision"] = float(average_precision_score(y_te, proba_te))
        metrics["brier_raw"] = float(brier_score_loss(y_te, proba_te))
    except Exception:
        metrics["auc"] = None
        metrics["average_precision"] = None
        metrics["brier_raw"] = None
    pred50_raw = (proba_te >= 0.5).astype(int)
    metrics["precision_raw_at_0.5"] = float(precision_score(y_te, pred50_raw, zero_division=0))
    metrics["recall_raw_at_0.5"] = float(recall_score(y_te, pred50_raw, zero_division=0))

    # Reliability calibration per asset class, fitted on the earlier validation
    # window. The later window alone determines operating thresholds.
    # Raw XGBoost probabilities with scale_pos_weight are systematically
    # inflated; the exported tables let the TS scorer map raw proba -> realized
    # positive rate so the Watch "high" bucket means the same thing across
    # stable and volatile assets. Class tables need enough data; otherwise the
    # scorer falls back to the default table, then to the raw probability.
    X_cal = calibration_window[FEATURE_NAMES].to_numpy(dtype=float)
    y_cal = calibration_window[label_col].to_numpy(dtype=int)
    proba_cal = model.predict_proba(X_cal)[:, 1]
    y_all = np.asarray(y_cal)
    p_all = np.asarray(proba_cal)
    is_stable = calibration_window["symbol"].map(asset_class).eq("stable").values
    calibration = {
        "default": compute_calibration(y_all, p_all),
        "stable": compute_calibration(y_all[is_stable], p_all[is_stable]),
        "volatile": compute_calibration(y_all[~is_stable], p_all[~is_stable]),
    }
    if calibration["default"] is None:
        log(f"[{hours}h] skipped — validation data cannot support probability calibration.")
        return None

    X_operating = operating_window[FEATURE_NAMES].to_numpy(dtype=float)
    y_operating = operating_window[label_col].to_numpy(dtype=int)
    proba_operating = model.predict_proba(X_operating)[:, 1]
    calibrated_operating = calibrate_by_asset_class(
        proba_operating, operating_window["symbol"], calibration
    )
    risk_thresholds = select_operating_thresholds(y_operating, calibrated_operating)
    validation_high = (calibrated_operating >= risk_thresholds["high"]).astype(int)
    metrics["validation_precision_at_high_threshold"] = float(
        precision_score(y_operating, validation_high, zero_division=0)
    )
    metrics["validation_recall_at_high_threshold"] = float(
        recall_score(y_operating, validation_high, zero_division=0)
    )

    calibrated_te = calibrate_by_asset_class(proba_te, test["symbol"], calibration)
    pred50 = (calibrated_te >= 0.5).astype(int)
    pred_medium = (calibrated_te >= risk_thresholds["medium"]).astype(int)
    pred_high = (calibrated_te >= risk_thresholds["high"]).astype(int)
    metrics["brier_calibrated"] = float(brier_score_loss(y_te, calibrated_te))
    metrics["precision_at_0.5"] = float(precision_score(y_te, pred50, zero_division=0))
    metrics["recall_at_0.5"] = float(recall_score(y_te, pred50, zero_division=0))
    metrics["precision_at_medium_threshold"] = float(
        precision_score(y_te, pred_medium, zero_division=0)
    )
    metrics["recall_at_medium_threshold"] = float(
        recall_score(y_te, pred_medium, zero_division=0)
    )
    metrics["precision_at_high_threshold"] = float(
        precision_score(y_te, pred_high, zero_division=0)
    )
    metrics["recall_at_high_threshold"] = float(recall_score(y_te, pred_high, zero_division=0))
    log(f"[{hours}h] Metrics: {metrics}")
    log(
        f"[{hours}h] Calibration tables: "
        f"default={'yes' if calibration['default'] else 'no'}, "
        f"stable={'yes' if calibration['stable'] else 'no'}, "
        f"volatile={'yes' if calibration['volatile'] else 'no'}"
    )

    # Verification samples: the TS inference must reproduce these probabilities.
    sample_idx = np.linspace(0, len(test) - 1, num=min(VERIFICATION_SAMPLE_COUNT, len(test))).astype(int)
    verification = [[X_te[i].tolist(), float(proba_te[i])] for i in sample_idx]

    # The final fit uses the median tree count selected by forward folds.
    # Export exactly those trees so the TS scorer reproduces predict_proba.
    all_dumps = booster.get_dump(dump_format="json")
    used_dumps = all_dumps[: metrics["best_iteration"] + 1]
    trees = [flatten_tree(json.loads(d)) for d in used_dumps]
    log(f"[{hours}h] Exported {len(trees)} trees (selected by forward folds).")

    regression_comparison = None
    if incumbent_horizon:
        try:
            incumbent_metrics = evaluate_exported_horizon(incumbent_horizon, test, label_col)
            candidate_metrics = {
                key: metrics[key]
                for key in ("auc", "average_precision", "brier_raw", "brier_calibrated")
            }
            regression_comparison = {
                "population": "current_test_window",
                "testStart": test["snapshot_hour"].min().isoformat(),
                "testEnd": test["snapshot_hour"].max().isoformat(),
                "nTest": int(len(test)),
                "nPositiveTest": int(y_te.sum()),
                "candidate": candidate_metrics,
                "incumbent": incumbent_metrics,
            }
            log(
                f"[{hours}h] Same-window incumbent comparison: "
                f"candidate={candidate_metrics}, incumbent={incumbent_metrics}"
            )
        except Exception as exc:  # noqa: BLE001 - gate will fail closed when comparison is absent
            log(f"[{hours}h] Could not score incumbent on current test window: {exc}")

    return {
        "evalWindowHours": hours,
        "featureNames": FEATURE_NAMES,
        "neutralFill": NEUTRAL_FILL,
        "baseScore": 0.5,  # logit(0.5) = 0, so proba = sigmoid(sum of leaves)
        "riskThresholds": risk_thresholds,
        "trees": trees,
        "calibration": calibration,
        "metrics": metrics,
        "regressionComparison": regression_comparison,
        "verificationSamples": verification,
        "verificationTolerance": VERIFICATION_TOLERANCE,
    }


def main() -> int:
    base_url = os.environ.get("SUPABASE_URL") or os.environ.get("NEXT_PUBLIC_SUPABASE_URL")
    service_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
    if not base_url or not service_key:
        log("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set.")
        return 1

    incumbent_horizons = {}
    try:
        with open(MODEL_PATH) as incumbent_file:
            incumbent = json.load(incumbent_file)
        comparable = (
            incumbent.get("active")
            and incumbent.get("labelSpecVersion") == LABEL_SPEC_VERSION
        )
        if comparable:
            if incumbent.get("version") == 2:
                incumbent_horizons = incumbent.get("horizons") or {}
            elif incumbent.get("trees"):
                incumbent_horizons = {"6h": incumbent}
        else:
            log(
                "Incumbent model uses a different label specification; "
                "comparison skipped."
            )
    except (OSError, ValueError) as exc:
        log(f"Incumbent model unavailable for same-window comparison ({exc}).")

    with open(os.path.join(EXPORTED_DATA_DIR, "manifest.json"), encoding="utf-8") as manifest_file:
        manifest = json.load(manifest_file)
    watermark = manifest.get("watermark") if isinstance(manifest, dict) else None
    file_hashes = manifest.get("fileHashes") if isinstance(manifest, dict) else None
    if (
        not isinstance(manifest, dict)
        or manifest.get("version") != 1
        or not isinstance(watermark, str)
        or not re.fullmatch(r"[a-f0-9]{64}", watermark)
        or not isinstance(file_hashes, dict)
    ):
        raise RuntimeError("ML export manifest is missing a valid data watermark")
    expected_files = {"hourly.json", "fine.json", "health.json", "market.json"}
    if set(file_hashes) != expected_files:
        raise RuntimeError("ML export manifest has an unexpected dataset inventory")
    watermark_digest = hashlib.sha256()
    for name in sorted(expected_files):
        expected_hash = file_hashes[name]
        if not isinstance(expected_hash, str) or not re.fullmatch(r"[a-f0-9]{64}", expected_hash):
            raise RuntimeError(f"ML export manifest has an invalid checksum for {name}")
        with open(os.path.join(EXPORTED_DATA_DIR, name), "rb") as exported_file:
            actual_hash = hashlib.sha256(exported_file.read()).hexdigest()
        if actual_hash != expected_hash:
            raise RuntimeError(f"ML exported data checksum mismatch: {name}")
        watermark_digest.update(f"{name}\0{actual_hash}\n".encode("utf-8"))
    if watermark_digest.hexdigest() != watermark:
        raise RuntimeError("ML export watermark does not match the dataset checksums")
    exported_hourly = read_exported_rows("hourly")
    if exported_hourly.empty:
        raise RuntimeError("Turso and Archive B returned no hourly rows; refusing empty training input")
    try:
        supabase_hourly = fetch_rows(base_url, service_key)
    except Exception as exc:  # noqa: BLE001 - Turso and Archive B are authoritative fallbacks
        log(f"Primary Supabase hourly read unavailable ({exc}); using exported sources.")
        supabase_hourly = pd.DataFrame()
    primary_hourly_rows = len(supabase_hourly)
    df = merge_snapshot_sources(supabase_hourly, exported_hourly, "snapshot_hour")
    log(f"Fetched {len(df)} rows, {df['symbol'].nunique() if not df.empty else 0} symbols.")

    if len(df) < MIN_TOTAL:
        raise RuntimeError(f"Insufficient raw training data ({len(df)} < {MIN_TOTAL})")

    log("Building labeled dataset (mining 1h + 6h-ahead outcomes)...")
    health_df = fetch_health_rows(base_url, service_key)
    primary_health_rows = len(health_df)
    exported_health_rows = read_exported_rows("health")
    exported_health = aggregate_exported_health_rows(exported_health_rows)
    if not exported_health.empty:
        health_df = pd.concat([health_df, exported_health], ignore_index=True)
        health_df = (
            health_df.groupby(["symbol", "snapshot_hour"], as_index=False, sort=True)
            .agg({
                "agreement": "mean",
                "outlier_count": "mean",
                "stale_count": "mean",
                "avg_reputation": "mean",
                "min_reputation": "min",
            })
        )
    exported_market = read_exported_rows("market")
    try:
        ref_df = fetch_market_reference_rows(base_url, service_key)
    except Exception as exc:  # noqa: BLE001 - only tolerate when the licensed Turso read succeeded
        if exported_market.empty:
            raise
        log(f"Primary Supabase market-reference read unavailable ({exc}); using Turso export.")
        ref_df = pd.DataFrame()
    primary_market_rows = len(ref_df)
    if not exported_market.empty:
        exported_market["snapshot_hour"] = pd.to_datetime(
            exported_market["ref_hour"], utc=True, format="mixed"
        )
        exported_market = exported_market.rename(
            columns={
                "median_bid_ask_spread_pct": "median_bid_ask_spread_pct",
                "median_volume": "median_volume",
            }
        )
        exported_market = exported_market[
            [
                "symbol", "snapshot_hour", "ref_price", "exchange_count",
                "cross_exchange_spread_pct", "median_bid_ask_spread_pct", "median_volume",
            ]
        ]
        ref_df = pd.concat([ref_df, exported_market], ignore_index=True)
        ref_df = ref_df.drop_duplicates(["symbol", "snapshot_hour"], keep="last")
    # The 15-minute spine is part of the label definition. Falling back to
    # hourly-only labels would silently change the target while keeping the
    # same labelSpecVersion, so a missing source must stop this retrain.
    exported_fine = read_exported_rows("fine")
    if exported_fine.empty:
        raise RuntimeError("Turso and Archive B returned no 15-minute rows; refusing comparable-label training")
    try:
        supabase_fine = fetch_fine_rows(base_url, service_key)
    except Exception as exc:  # noqa: BLE001 - Turso and Archive B are authoritative fallbacks
        log(f"Primary Supabase fine-price read unavailable ({exc}); using exported sources.")
        supabase_fine = pd.DataFrame()
    primary_fine_rows = len(supabase_fine)
    fine_rows = merge_snapshot_sources(supabase_fine, exported_fine, "snapshot_ts")
    if fine_rows.empty:
        raise RuntimeError("price_snapshots returned no rows; cannot train comparable labels")
    fine_event_df = build_fine_event_frame(fine_rows)
    log(
        f"Fetched {len(fine_rows)} fine rows -> {len(fine_event_df)} "
        "15-minute future-event observations."
    )
    try:
        flywheel_rows = fetch_flywheel_rows(base_url, service_key)
    except Exception as exc:  # noqa: BLE001 - mined history remains sufficient
        log(f"pre_trade_checks flywheel unavailable ({exc}); using mined examples only.")
        flywheel_rows = pd.DataFrame()

    watermark = combined_data_watermark(
        manifest["watermark"],
        {
            "hourly": df,
            "fine": fine_rows,
            "health": health_df,
            "market": ref_df,
            "flywheel": flywheel_rows,
        },
    )
    try:
        with open(WATERMARK_PATH, encoding="utf-8") as state_file:
            previous_state = json.load(state_file)
    except FileNotFoundError:
        previous_state = {}
    if isinstance(previous_state, dict) and previous_state.get("watermark") == watermark:
        log("No new source watermark; keeping the incumbent model unchanged.")
        return 10

    data = build_dataset(df, health_df, ref_df, fine_event_df)
    if lost_market_reference_coverage(data, incumbent_horizons):
        log("Market-reference coverage disappeared despite a deployed Track-B model; retaining incumbent.")
        return 1
    flywheel = build_flywheel_frame(flywheel_rows)
    data = merge_flywheel_examples(data, flywheel)
    log(
        f"Fetched {len(flywheel_rows)} version-compatible live checks -> "
        f"{len(flywheel)} de-duplicated flywheel examples."
    )
    n_total = len(data)
    log(f"Dataset: {n_total} examples.")
    n_ref = int(data["market_reference_available"].eq(1).sum())
    log(f"  rows with market-reference coverage: {n_ref} ({100*n_ref/max(n_total,1):.1f}%)")
    for h in HORIZONS:
        n_pos = int(data[f"label_{h}h"].sum())
        n_div = int(data[f"ev_div_{h}h"].sum())
        log(
            f"  {h}h positives: {n_pos} ({100*n_pos/max(n_total,1):.2f}%)"
            f" | of which Track-B divergence: {n_div}"
        )

    evaluation_context = {
        "schemaVersion": 1,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "input": {
            "lookbackWeeks": int(os.environ.get("ML_TRAINING_LOOKBACK_WEEKS", "8")),
            "cutoff": manifest.get("cutoff"),
            "exportCapturedAt": manifest.get("capturedAt"),
            "exportWatermark": manifest["watermark"],
            "combinedWatermark": watermark,
            "labelSpecVersion": LABEL_SPEC_VERSION,
        },
        "sourceRows": {
            "exported": manifest.get("sourceCounts"),
            "primarySupabase": {
                "hourly": primary_hourly_rows,
                "fine": primary_fine_rows,
                "health": primary_health_rows,
                "market": primary_market_rows,
            },
            "merged": {
                "hourly": len(df),
                "fine": len(fine_rows),
                "fineEventObservations": len(fine_event_df),
                "health": len(health_df),
                "market": len(ref_df),
            },
            "flywheel": {
                "compatibleChecks": len(flywheel_rows),
                "deduplicatedExamples": len(flywheel),
            },
        },
        "dataset": {
            "examples": n_total,
            "marketReferenceRows": n_ref,
            "marketReferenceCoverage": n_ref / n_total if n_total else None,
            "horizons": {
                f"{h}h": {
                    "positiveRows": int(data[f"label_{h}h"].sum()),
                    "priceEvents": int(data[f"ev_price_{h}h"].sum()),
                    "deviationEvents": int(data[f"ev_dev_{h}h"].sum()),
                    "divergenceEvents": int(data[f"ev_div_{h}h"].sum()),
                }
                for h in HORIZONS
            },
        },
        "horizonSplits": {
            f"{h}h": horizon_split_diagnostics(data, h) for h in HORIZONS
        },
    }
    with open(
        os.path.join(EXPORTED_DATA_DIR, "evaluation-context.json"),
        "w",
        encoding="utf-8",
    ) as context_file:
        json.dump(evaluation_context, context_file, indent=2, allow_nan=False)
        context_file.write("\n")

    if n_total < MIN_TOTAL:
        raise RuntimeError(f"Insufficient labeled training data (total={n_total} < {MIN_TOTAL})")

    horizons = {}
    for h in HORIZONS:
        name = f"{h}h"
        horizons[name] = train_horizon(data, h, incumbent_horizons.get(name))

    # Must have at least the 6h model, else the whole model is inactive.
    if not horizons.get("6h"):
        write_processed_watermark(watermark)
        return write_null_model("6h horizon failed to train (insufficient positives)")

    # Aggregate metrics for quick status display.
    metrics_summary = {name: h["metrics"] for name, h in horizons.items() if h}

    model_json = {
        "version": 2,
        "active": True,
        "trainedAt": datetime.now(timezone.utc).isoformat(),
        "featureSchemaVersion": FEATURE_SCHEMA_VERSION,
        "labelSpecVersion": LABEL_SPEC_VERSION,
        "evaluationSpecVersion": EVALUATION_SPEC_VERSION,
        "trainingPopulation": "currently_normal_hourly_plus_deduplicated_live_checks",
        "labelDefinition": (
            f"consensus price moves >= {PRICE_MOVE_PCT}% OR cross-oracle deviation >= "
            f"{DEVIATION_PCT}% OR oracle-vs-market divergence >= {MARKET_DIVERGENCE_PCT}% "
            f"within H hours (label spec v{LABEL_SPEC_VERSION})"
        ),
        "featureNames": FEATURE_NAMES,
        "horizons": horizons,
        "metrics": metrics_summary,
    }

    os.makedirs(os.path.dirname(MODEL_PATH), exist_ok=True)
    with open(MODEL_PATH, "w") as f:
        json.dump(model_json, f, indent=2)
    write_processed_watermark(watermark)
    active_horizons = [k for k, v in horizons.items() if v]
    log(f"Wrote model to {MODEL_PATH} (horizons: {active_horizons}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
