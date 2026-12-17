#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const config = require("../config.json");
const { resolveSymbolBarsForRange } = require("../data_provider");
const { writeJsonAtomic } = require("../atomic_json_store");
const { runtimePath } = require("../runtime_paths");
const { buildMlFeatureMatrix } = require("../research/ml_feature_builder");
const {
  runLightgbm,
  regressionMetrics,
  directionMetrics
} = require("../research/ml_alpha_engine");

const LEGACY_V1_FEATURES = [
  "ema_spread",
  "rsi",
  "macd_histogram",
  "atr_pct",
  "volatility_20",
  "volume_ratio",
  "momentum_20",
  "bull_prob",
  "sideways_prob",
  "high_vol_prob",
  "multimodal_fused"
];

function parseArgs(argv) {
  const args = {
    symbol: "600601.SH",
    startDate: "2023-01-01",
    endDate: new Date().toISOString().slice(0, 10),
    outerHoldoutRows: 60,
    source: "tushare"
  };
  for (let i = 2; i < argv.length; i += 1) {
    const [key, inline] = String(argv[i]).split("=", 2);
    const value = inline ?? argv[i + 1];
    if (inline === undefined) i += 1;
    if (key === "--symbol") args.symbol = value;
    else if (key === "--start") args.startDate = value;
    else if (key === "--end") args.endDate = value;
    else if (key === "--outer-holdout-rows") args.outerHoldoutRows = Number(value);
    else if (key === "--source") args.source = value;
    else throw new Error(`Unknown argument: ${key}`);
  }
  return args;
}

function sha256(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function buildSealedSplit(rowCount, options = {}) {
  const horizon = Math.max(1, Number(options.forwardHorizon || 5));
  const embargo = Math.max(horizon, Number(options.embargoRows || horizon));
  const outerRows = Math.max(30, Number(options.outerHoldoutRows || 60));
  const outerStart = rowCount - outerRows;
  const developmentEnd = outerStart - embargo;
  if (developmentEnd < 100) {
    return { usable: false, reason: "insufficient_development_rows", rowCount, outerRows, embargo };
  }

  const validationRows = Math.max(30, Math.floor(developmentEnd * 0.2));
  const validationStart = developmentEnd - validationRows;
  const trainEnd = validationStart - embargo;
  if (trainEnd < 60) {
    return { usable: false, reason: "insufficient_training_rows", rowCount, outerRows, embargo };
  }

  return {
    usable: true,
    train: Array.from({ length: trainEnd }, (_, i) => i),
    validation: Array.from({ length: developmentEnd - validationStart }, (_, i) => validationStart + i),
    test: Array.from({ length: rowCount - outerStart }, (_, i) => outerStart + i),
    embargo_rows: embargo,
    outer_holdout_rows: outerRows,
    outer_holdout_start_index: outerStart,
    outer_holdout_excluded_from_selection: true,
    outer_holdout_touched_once: true
  };
}

function evaluateSchema(name, featureNames, matrix, split) {
  const out = runLightgbm({
    feature_names: featureNames,
    rows: matrix.rows,
    splits: { train: split.train, validation: split.validation, test: split.test },
    lightgbm: config.ml_alpha?.lightgbm || {},
    use_optuna: false,
    save_model: false
  });
  if (!out.ok) return { schema: name, ok: false, error: out.error };
  const predictions = out.metrics?.test?.predictions || {};
  const yTrue = predictions.y_true || [];
  const yPred = predictions.y_pred || [];
  return {
    schema: name,
    ok: true,
    feature_names: featureNames,
    feature_count: featureNames.length,
    sealed_outer_holdout: {
      ...regressionMetrics(yTrue, yPred),
      ...directionMetrics(yTrue, yPred)
    },
    train: {
      r2: out.metrics?.train?.r2 ?? null,
      rmse: out.metrics?.train?.rmse ?? null
    },
    validation: {
      r2: out.metrics?.validation?.r2 ?? null,
      rmse: out.metrics?.validation?.rmse ?? null
    },
    best_iteration: out.best_iteration ?? null,
    feature_importance: (out.feature_importance || []).slice(0, 12)
  };
}

function compare(v1, v2) {
  if (!v1.ok || !v2.ok) return { eligible: false, reason: "schema_execution_failed" };
  const a = v1.sealed_outer_holdout;
  const b = v2.sealed_outer_holdout;
  const delta = (x, y) => Number.isFinite(x) && Number.isFinite(y) ? Number((y - x).toFixed(8)) : null;
  const deltas = {
    rank_ic: delta(a.rank_ic, b.rank_ic),
    r2: delta(a.r2, b.r2),
    rmse: delta(a.rmse, b.rmse),
    mae: delta(a.mae, b.mae),
    direction_accuracy: delta(a.direction_accuracy, b.direction_accuracy)
  };
  const wins = [
    deltas.rank_ic > 0,
    deltas.r2 > 0,
    deltas.rmse < 0,
    deltas.mae < 0,
    deltas.direction_accuracy > 0
  ].filter(Boolean).length;
  return {
    eligible: true,
    deltas_v2_minus_v1: deltas,
    metric_wins_v2: wins,
    verdict:
      wins >= 4 && Number.isFinite(b.rank_ic) && b.rank_ic > 0
        ? "v2_promising_requires_cross_symbol_confirmation"
        : wins >= 3
          ? "mixed_evidence_do_not_promote_yet"
          : "v2_not_supported_by_this_holdout"
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const resolved = resolveSymbolBarsForRange(args.symbol, args.startDate, args.endDate, {
    source: args.source,
    useCase: "ml_alpha",
    priceSemantics: "adjusted",
    allowMockFallback: false
  });
  if (!resolved.bars?.length || resolved.is_mock) {
    throw new Error(`No real bars loaded: ${resolved.errors?.join(" | ") || resolved.source || "unknown"}`);
  }

  const matrix = buildMlFeatureMatrix(resolved.bars, {
    skip_sentiment: true,
    historical_training_use_fundamentals: false,
    historical_training_use_sentiment: false,
    feature_schema_version: "ml_features.v2"
  });
  if (!matrix.usable) throw new Error(`Feature matrix unusable: ${matrix.reason}`);

  const split = buildSealedSplit(matrix.rows.length, {
    forwardHorizon: matrix.forward_horizon,
    embargoRows: matrix.forward_horizon,
    outerHoldoutRows: args.outerHoldoutRows
  });
  if (!split.usable) throw new Error(`Sealed split unusable: ${split.reason}`);

  const v1 = evaluateSchema("ml_features.v1_legacy", LEGACY_V1_FEATURES, matrix, split);
  const v2 = evaluateSchema("ml_features.v2", matrix.training_feature_names, matrix, split);
  const outerRows = split.test.map((i) => matrix.rows[i]);
  const report = {
    schema: "sealed_ml_feature_comparison.v1",
    generated_at: new Date().toISOString(),
    banner: "BACKTEST / RESEARCH ONLY",
    simulation_only: true,
    symbol: args.symbol,
    date_range: { start: args.startDate, end: args.endDate },
    data: {
      source: resolved.source,
      quality: resolved.quality,
      price_semantics: resolved.price_semantics,
      bar_count: resolved.bars.length,
      labeled_row_count: matrix.rows.length,
      dataset_hash: sha256(resolved.bars)
    },
    sealed_outer_holdout: {
      role: "sealed_outer_holdout",
      start_date: outerRows[0]?.date || null,
      end_date: outerRows.at(-1)?.date || null,
      rows: outerRows.length,
      forward_horizon: matrix.forward_horizon,
      embargo_rows: split.embargo_rows,
      excluded_from_selection: true,
      touched_once: true
    },
    schemas: { v1, v2 },
    comparison: compare(v1, v2),
    interpretation_guard:
      "A single-symbol sealed holdout cannot promote a feature schema. Confirm on a frozen cross-symbol basket before registry promotion."
  };

  const safeSymbol = args.symbol.replace(/[^A-Z0-9_-]/gi, "_");
  const outputPath = runtimePath("reports", `ml_feature_oos_${safeSymbol}_${args.endDate}.json`);
  writeJsonAtomic(outputPath, report);
  process.stdout.write(`${JSON.stringify({ ...report, output_path: outputPath }, null, 2)}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message || String(error)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { LEGACY_V1_FEATURES, buildSealedSplit, evaluateSchema, compare };
