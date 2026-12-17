#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const config = require("../config.json");
const { resolveSymbolBarsForRange } = require("../data_provider");
const { writeJsonAtomic } = require("../atomic_json_store");
const { runtimePath } = require("../runtime_paths");
const { buildMlFeatureMatrix } = require("../research/ml_feature_builder");
const { runLightgbm, regressionMetrics, directionMetrics } = require("../research/ml_alpha_engine");

const SYMBOLS = ["600601.SH", "600519.SH", "000001.SZ", "002594.SZ"];
const FEATURE_SETS = {
  v1_validated: [
    "ema_spread", "rsi", "macd_histogram", "atr_pct", "volatility_20",
    "volume_ratio", "momentum_20", "bull_prob", "sideways_prob",
    "high_vol_prob", "multimodal_fused"
  ],
  v2_lean: [
    "ema_spread", "price_to_ema20", "ema20_slope_5", "ema_trend_age",
    "ema_cross_event", "rsi_centered", "macd_histogram_atr", "atr_pct",
    "volatility_20", "volume_ratio", "momentum_20", "bull_prob",
    "sideways_prob", "high_vol_prob", "multimodal_fused"
  ],
  v2_full: [
    "ema_spread", "price_to_ema20", "price_to_ema60", "ema20_slope_5",
    "ema60_slope_5", "ema_trend_age", "ema_cross_event", "rsi_centered",
    "rsi_overbought", "rsi_oversold", "macd_histogram_atr", "atr_pct",
    "volatility_20", "volume_ratio", "momentum_20", "bull_prob",
    "sideways_prob", "high_vol_prob", "multimodal_fused"
  ]
};
const LABELS = ["raw_return", "atr_scaled_return"];

function sha256(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function prepareLabels(rows) {
  return rows.map((row) => ({
    ...row,
    future_return_5d_atr_scaled:
      Number.isFinite(row.future_return_5d) && Number.isFinite(row.atr_pct)
        ? row.future_return_5d / Math.max(0.005, row.atr_pct)
        : null
  }));
}

function buildPurgedFolds(rowCount, options = {}) {
  const minTrain = Number(options.minTrain || 360);
  const validationRows = Number(options.validationRows || 60);
  const testRows = Number(options.testRows || 60);
  const stepRows = Number(options.stepRows || 120);
  const purgeRows = Math.max(Number(options.purgeRows || 5), Number(options.forwardHorizon || 5));
  const folds = [];
  for (let testStart = minTrain; testStart + testRows <= rowCount; testStart += stepRows) {
    const validationEnd = testStart - purgeRows;
    const validationStart = validationEnd - validationRows;
    const trainEnd = validationStart - purgeRows;
    if (trainEnd < 120) continue;
    folds.push({
      fold: folds.length + 1,
      train: Array.from({ length: trainEnd }, (_, i) => i),
      validation: Array.from({ length: validationRows }, (_, i) => validationStart + i),
      test: Array.from({ length: testRows }, (_, i) => testStart + i),
      purge_rows: purgeRows
    });
  }
  return folds;
}

function rawPredictionMetrics(rows, testIndices, label, output) {
  const prediction = output.metrics?.test?.predictions || {};
  const modelPred = prediction.y_pred || [];
  const yTrue = testIndices.map((index) => rows[index].future_return_5d);
  const yPred = modelPred.map((value, offset) => {
    if (label === "raw_return") return value;
    const atrPct = rows[testIndices[offset]]?.atr_pct;
    return Number.isFinite(atrPct) ? value * Math.max(0.005, atrPct) : null;
  });
  const validTrue = [];
  const validPred = [];
  for (let i = 0; i < yTrue.length; i += 1) {
    if (Number.isFinite(yTrue[i]) && Number.isFinite(yPred[i])) {
      validTrue.push(yTrue[i]);
      validPred.push(yPred[i]);
    }
  }
  return { ...regressionMetrics(validTrue, validPred), ...directionMetrics(validTrue, validPred) };
}

function evaluateCandidate(rows, folds, featureSetName, label) {
  const features = FEATURE_SETS[featureSetName];
  const labelName = label === "raw_return" ? "future_return_5d" : "future_return_5d_atr_scaled";
  const foldResults = [];
  for (const fold of folds) {
    const output = runLightgbm({
      feature_names: features,
      label_name: labelName,
      rows,
      splits: { train: fold.train, validation: fold.validation, test: fold.test },
      lightgbm: {
        ...(config.ml_alpha?.lightgbm || {}),
        n_estimators: Math.min(120, Number(config.ml_alpha?.lightgbm?.n_estimators || 120)),
        early_stopping_rounds: Math.min(20, Number(config.ml_alpha?.lightgbm?.early_stopping_rounds || 20))
      },
      use_optuna: false,
      save_model: false
    });
    if (!output.ok) {
      foldResults.push({ fold: fold.fold, ok: false, error: output.error });
      continue;
    }
    foldResults.push({
      fold: fold.fold,
      ok: true,
      train_end: rows[fold.train.at(-1)]?.date || null,
      validation_start: rows[fold.validation[0]]?.date || null,
      test_start: rows[fold.test[0]]?.date || null,
      test_end: rows[fold.test.at(-1)]?.date || null,
      purge_rows: fold.purge_rows,
      best_iteration: output.best_iteration ?? null,
      raw_return_metrics: rawPredictionMetrics(rows, fold.test, label, output),
      top_features: (output.feature_importance || []).slice(0, 8)
    });
  }
  const valid = foldResults.filter((fold) => fold.ok);
  const rankIcs = valid.map((fold) => fold.raw_return_metrics.rank_ic).filter(Number.isFinite);
  const r2s = valid.map((fold) => fold.raw_return_metrics.r2).filter(Number.isFinite);
  const directions = valid.map((fold) => fold.raw_return_metrics.direction_accuracy).filter(Number.isFinite);
  return {
    feature_set: featureSetName,
    label,
    feature_count: features.length,
    feature_names: features,
    fold_count: foldResults.length,
    valid_fold_count: valid.length,
    summary: {
      mean_rank_ic: mean(rankIcs),
      median_rank_ic: median(rankIcs),
      worst_rank_ic: rankIcs.length ? Math.min(...rankIcs) : null,
      positive_rank_ic_ratio: rankIcs.length ? rankIcs.filter((value) => value > 0).length / rankIcs.length : null,
      mean_r2: mean(r2s),
      median_r2: median(r2s),
      mean_direction_accuracy: mean(directions)
    },
    folds: foldResults
  };
}

function rankCandidates(candidates) {
  return candidates.map((candidate) => {
    const summary = candidate.summary;
    const score =
      Number(summary.median_rank_ic || 0) +
      0.35 * Number(summary.mean_rank_ic || 0) +
      0.15 * (Number(summary.positive_rank_ic_ratio || 0) - 0.5) +
      0.1 * (Number(summary.mean_direction_accuracy || 0) - 0.5) +
      0.1 * Math.min(0, Number(summary.worst_rank_ic || 0));
    return { ...candidate, inner_cv_score: Number(score.toFixed(8)) };
  }).sort((a, b) => b.inner_cv_score - a.inner_cv_score);
}

async function main() {
  const symbolReports = [];
  for (const symbol of SYMBOLS) {
    const resolved = resolveSymbolBarsForRange(symbol, "2023-01-01", "2026-07-23", {
      source: "tushare",
      useCase: "ml_alpha",
      priceSemantics: "adjusted",
      allowMockFallback: false
    });
    if (!resolved.bars?.length || resolved.is_mock) throw new Error(`No real bars for ${symbol}`);
    const matrix = buildMlFeatureMatrix(resolved.bars, {
      skip_sentiment: true,
      historical_training_use_fundamentals: false,
      historical_training_use_sentiment: false,
      feature_schema_version: "ml_features.v2"
    });
    const outerHoldoutRows = 60;
    const purgeRows = Math.max(5, Number(matrix.forward_horizon || 5));
    const outerStart = matrix.rows.length - outerHoldoutRows;
    const developmentRows = prepareLabels(matrix.rows.slice(0, outerStart - purgeRows));
    const folds = buildPurgedFolds(developmentRows.length, {
      forwardHorizon: matrix.forward_horizon,
      purgeRows,
      minTrain: 360,
      validationRows: 60,
      testRows: 60,
      stepRows: 120
    });
    if (folds.length < 3) throw new Error(`Insufficient inner folds for ${symbol}`);
    const candidates = [];
    for (const featureSetName of Object.keys(FEATURE_SETS)) {
      for (const label of LABELS) candidates.push(evaluateCandidate(developmentRows, folds, featureSetName, label));
    }
    symbolReports.push({
      symbol,
      dataset_hash: sha256(resolved.bars),
      data_quality: resolved.quality,
      development_end: developmentRows.at(-1)?.date || null,
      sealed_outer_holdout_start: matrix.rows[outerStart]?.date || null,
      sealed_outer_holdout_accessed: false,
      purge_rows_before_outer_holdout: purgeRows,
      fold_count: folds.length,
      candidates
    });
  }

  const pooled = [];
  for (const featureSetName of Object.keys(FEATURE_SETS)) {
    for (const label of LABELS) {
      const perSymbol = symbolReports.map((report) =>
        report.candidates.find((candidate) => candidate.feature_set === featureSetName && candidate.label === label)
      );
      const rankIcs = perSymbol.flatMap((candidate) =>
        candidate.folds.filter((fold) => fold.ok).map((fold) => fold.raw_return_metrics.rank_ic).filter(Number.isFinite)
      );
      const directions = perSymbol.flatMap((candidate) =>
        candidate.folds.filter((fold) => fold.ok).map((fold) => fold.raw_return_metrics.direction_accuracy).filter(Number.isFinite)
      );
      pooled.push({
        feature_set: featureSetName,
        label,
        feature_count: FEATURE_SETS[featureSetName].length,
        symbol_count: perSymbol.length,
        fold_count: rankIcs.length,
        summary: {
          mean_rank_ic: mean(rankIcs),
          median_rank_ic: median(rankIcs),
          worst_rank_ic: rankIcs.length ? Math.min(...rankIcs) : null,
          positive_rank_ic_ratio: rankIcs.filter((value) => value > 0).length / rankIcs.length,
          mean_direction_accuracy: mean(directions)
        }
      });
    }
  }

  const report = {
    schema: "ml_feature_inner_purged_cv.v1",
    generated_at: new Date().toISOString(),
    banner: "BACKTEST / RESEARCH ONLY",
    simulation_only: true,
    selection_scope: "development_only",
    sealed_outer_holdout_accessed: false,
    leakage_guard:
      "All candidate selection uses rows ending before the previously sealed outer holdout, with purge_rows >= forward_horizon.",
    feature_sets: FEATURE_SETS,
    label_designs: {
      raw_return: "future_return_5d",
      atr_scaled_return: "future_return_5d / max(current_atr_pct, 0.005); predictions converted back to raw return before comparison"
    },
    ranking: rankCandidates(pooled),
    symbols: symbolReports,
    promotion_guard:
      "Inner-CV ranking may nominate an experimental schema only. It cannot validate or promote a schema without a new untouched outer holdout."
  };
  const outputPath = runtimePath("reports", "ml_feature_inner_purged_cv_2026-07-23.json");
  writeJsonAtomic(outputPath, report);
  process.stdout.write(`${JSON.stringify({
    output_path: outputPath,
    sealed_outer_holdout_accessed: false,
    ranking: report.ranking
  }, null, 2)}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message || String(error)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { FEATURE_SETS, LABELS, prepareLabels, buildPurgedFolds, rawPredictionMetrics, rankCandidates };
