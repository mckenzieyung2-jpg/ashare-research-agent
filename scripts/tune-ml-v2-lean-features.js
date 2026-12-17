#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const config = require("../config.json");
const { resolveSymbolBarsForRange } = require("../data_provider");
const { writeJsonAtomic } = require("../atomic_json_store");
const { runtimePath } = require("../runtime_paths");
const { buildMlFeatureMatrix } = require("../research/ml_feature_builder");
const { runLightgbm } = require("../research/ml_alpha_engine");
const {
  FEATURE_SETS,
  prepareLabels,
  buildPurgedFolds,
  rawPredictionMetrics
} = require("./research-ml-v2-inner-cv");

const SYMBOLS = ["600601.SH", "600519.SH", "000001.SZ", "002594.SZ"];
const PROFILES = {
  baseline_20_60: {},
  fast_all: {
    ema_fast_period: 10, ema_slow_period: 30, slope_lookback: 3, trend_age_cap: 30,
    rsi_period: 9, atr_period: 10, macd_fast_period: 8, macd_slow_period: 21,
    macd_signal_period: 5, volatility_period: 10, volume_lookback: 10, momentum_period: 10
  },
  medium_fast: {
    ema_fast_period: 15, ema_slow_period: 45, slope_lookback: 5, trend_age_cap: 40,
    rsi_period: 12, atr_period: 14, macd_fast_period: 10, macd_slow_period: 24,
    macd_signal_period: 7, volatility_period: 15, volume_lookback: 15, momentum_period: 15
  },
  slow_all: {
    ema_fast_period: 30, ema_slow_period: 90, slope_lookback: 10, trend_age_cap: 90,
    rsi_period: 21, atr_period: 21, macd_fast_period: 12, macd_slow_period: 26,
    macd_signal_period: 9, volatility_period: 40, volume_lookback: 40, momentum_period: 40
  },
  fast_trend_only: {
    ema_fast_period: 10, ema_slow_period: 30, slope_lookback: 3, trend_age_cap: 20
  },
  slow_trend_only: {
    ema_fast_period: 30, ema_slow_period: 90, slope_lookback: 10, trend_age_cap: 90
  },
  responsive_oscillators: {
    rsi_period: 9, atr_period: 10, macd_fast_period: 8, macd_slow_period: 21, macd_signal_period: 5
  },
  slow_context_only: {
    rsi_period: 21, atr_period: 21, volatility_period: 40, volume_lookback: 40, momentum_period: 40
  }
};

function sha256(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function runProfileFolds(rows, folds) {
  const results = [];
  for (const fold of folds) {
    const output = runLightgbm({
      feature_names: FEATURE_SETS.v2_lean,
      label_name: "future_return_5d",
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
    results.push(output.ok
      ? {
          ok: true,
          fold: fold.fold,
          test_start: rows[fold.test[0]]?.date || null,
          test_end: rows[fold.test.at(-1)]?.date || null,
          best_iteration: output.best_iteration ?? null,
          metrics: rawPredictionMetrics(rows, fold.test, "raw_return", output),
          top_features: (output.feature_importance || []).slice(0, 8)
        }
      : { ok: false, fold: fold.fold, error: output.error });
  }
  return results;
}

function summarizeProfile(profileName, profileParameters, symbolRuns) {
  const valid = symbolRuns.flatMap((run) => run.folds.filter((fold) => fold.ok));
  const rankIcs = valid.map((fold) => fold.metrics.rank_ic).filter(Number.isFinite);
  const r2s = valid.map((fold) => fold.metrics.r2).filter(Number.isFinite);
  const directions = valid.map((fold) => fold.metrics.direction_accuracy).filter(Number.isFinite);
  const perSymbolMedianRankIc = symbolRuns.map((run) => ({
    symbol: run.symbol,
    median_rank_ic: median(run.folds.filter((fold) => fold.ok).map((fold) => fold.metrics.rank_ic).filter(Number.isFinite))
  }));
  const summary = {
    mean_rank_ic: mean(rankIcs),
    median_rank_ic: median(rankIcs),
    worst_rank_ic: rankIcs.length ? Math.min(...rankIcs) : null,
    positive_rank_ic_ratio: rankIcs.length ? rankIcs.filter((value) => value > 0).length / rankIcs.length : null,
    mean_r2: mean(r2s),
    mean_direction_accuracy: mean(directions),
    per_symbol_median_rank_ic: perSymbolMedianRankIc,
    positive_symbol_ratio:
      perSymbolMedianRankIc.filter((row) => Number(row.median_rank_ic) > 0).length / perSymbolMedianRankIc.length
  };
  const robustScore =
    Number(summary.median_rank_ic || 0) +
    0.35 * Number(summary.mean_rank_ic || 0) +
    0.15 * (Number(summary.positive_rank_ic_ratio || 0) - 0.5) +
    0.15 * (Number(summary.positive_symbol_ratio || 0) - 0.5) +
    0.1 * (Number(summary.mean_direction_accuracy || 0) - 0.5) +
    0.1 * Math.min(0, Number(summary.worst_rank_ic || 0));
  const nominationChecks = {
    median_rank_ic: Number(summary.median_rank_ic) >= 0.03,
    positive_fold_coverage: Number(summary.positive_rank_ic_ratio) >= 0.625,
    worst_fold_floor: Number(summary.worst_rank_ic) >= -0.25,
    direction_accuracy: Number(summary.mean_direction_accuracy) >= 0.5,
    cross_symbol_coverage: Number(summary.positive_symbol_ratio) >= 0.75
  };
  return {
    profile: profileName,
    requested_parameters: profileParameters,
    effective_parameters: symbolRuns[0]?.effective_parameters || null,
    fold_count: valid.length,
    summary,
    robust_score: Number(robustScore.toFixed(8)),
    experimental_nomination_eligible: Object.values(nominationChecks).every(Boolean),
    nomination_checks: nominationChecks,
    symbols: symbolRuns
  };
}

async function main() {
  const datasets = [];
  for (const symbol of SYMBOLS) {
    const resolved = resolveSymbolBarsForRange(symbol, "2023-01-01", "2026-07-23", {
      source: "tushare",
      useCase: "ml_alpha",
      priceSemantics: "adjusted",
      allowMockFallback: false
    });
    if (!resolved.bars?.length || resolved.is_mock) throw new Error(`No real bars for ${symbol}`);
    datasets.push({ symbol, bars: resolved.bars, quality: resolved.quality, dataset_hash: sha256(resolved.bars) });
  }

  const profileReports = [];
  for (const [profileName, parameters] of Object.entries(PROFILES)) {
    const symbolRuns = [];
    for (const dataset of datasets) {
      const matrix = buildMlFeatureMatrix(dataset.bars, {
        skip_sentiment: true,
        historical_training_use_fundamentals: false,
        historical_training_use_sentiment: false,
        feature_schema_version: "ml_features.v2",
        feature_parameters: parameters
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
      symbolRuns.push({
        symbol: dataset.symbol,
        dataset_hash: dataset.dataset_hash,
        data_quality: dataset.quality,
        development_end: developmentRows.at(-1)?.date || null,
        sealed_outer_holdout_start: matrix.rows[outerStart]?.date || null,
        sealed_outer_holdout_accessed: false,
        effective_parameters: matrix.feature_parameters,
        folds: runProfileFolds(developmentRows, folds)
      });
    }
    profileReports.push(summarizeProfile(profileName, parameters, symbolRuns));
  }

  profileReports.sort((a, b) => b.robust_score - a.robust_score);
  const report = {
    schema: "ml_v2_lean_feature_tuning.v1",
    generated_at: new Date().toISOString(),
    banner: "BACKTEST / RESEARCH ONLY",
    simulation_only: true,
    feature_set: "v2_lean",
    feature_names: FEATURE_SETS.v2_lean,
    search_policy: "eight preregistered economically interpretable profiles; no Cartesian grid; no Optuna",
    sealed_outer_holdout_accessed: false,
    profiles: profileReports,
    recommendation: profileReports[0]?.experimental_nomination_eligible
      ? {
          decision: "nominate_top_profile_as_experimental_only",
          profile: profileReports[0].profile,
          parameters: profileReports[0].effective_parameters
        }
      : {
          decision: "no_profile_eligible_keep_validated_v1_default",
          top_profile: profileReports[0]?.profile || null
        },
    promotion_guard:
      "No tuned profile may be marked validated without a new untouched outer holdout after the profile is frozen."
  };
  const outputPath = runtimePath("reports", "ml_v2_lean_feature_tuning_2026-07-23.json");
  writeJsonAtomic(outputPath, report);
  process.stdout.write(`${JSON.stringify({
    output_path: outputPath,
    sealed_outer_holdout_accessed: false,
    recommendation: report.recommendation,
    ranking: profileReports.map((profile) => ({
      profile: profile.profile,
      robust_score: profile.robust_score,
      experimental_nomination_eligible: profile.experimental_nomination_eligible,
      summary: profile.summary,
      nomination_checks: profile.nomination_checks,
      effective_parameters: profile.effective_parameters
    }))
  }, null, 2)}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message || String(error)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { PROFILES, runProfileFolds, summarizeProfile };
