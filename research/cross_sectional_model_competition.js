"use strict";

const path = require("path");
const { spawnSync } = require("child_process");
const { runLightgbm } = require("./ml_alpha_engine");
const { pythonCommand: sharedPythonCommand } = require("../python_exec");
const {
  mean,
  median,
  evaluateCrossSectionalPredictions,
  evaluateExecutableRebalancePortfolio
} = require("./cross_sectional_validation");

const PYTHON_RUNNER = path.join(__dirname, "ml_cross_sectional_runner.py");

function pythonCommand() {
  return process.env.ASHARE_ML_PYTHON || sharedPythonCommand();
}

function runSklearn(payload) {
  const result = spawnSync(pythonCommand(), [PYTHON_RUNNER], {
    input: JSON.stringify(payload), encoding: "utf8", timeout: payload.timeout_ms || 180000,
    maxBuffer: 32 * 1024 * 1024
  });
  if (result.error) return { ok: false, error: result.error.message };
  if (result.status !== 0) return { ok: false, error: String(result.stderr || `python exit ${result.status}`) };
  try {
    return JSON.parse(String(result.stdout || "").trim().split("\n").filter(Boolean).at(-1));
  } catch (error) {
    return { ok: false, error: `invalid_runner_output:${error.message}` };
  }
}

function summarizeFolds(folds) {
  const valid = folds.filter((fold) => fold.ok);
  const values = (selector) => valid.map(selector).filter(Number.isFinite);
  const rankIc = values((fold) => fold.statistical.mean_daily_rank_ic);
  const spread = values((fold) => fold.statistical.mean_long_short_return);
  const afterCost = values((fold) => fold.statistical.mean_top_excess_after_cost);
  const turnover = values((fold) => fold.statistical.mean_top_turnover);
  const executableExcess = values((fold) => fold.executable?.cumulative_excess_return);
  const regimes = {};
  for (const fold of valid) {
    for (const [name, metrics] of Object.entries(fold.statistical.regime_stability || {})) {
      if (!regimes[name]) regimes[name] = [];
      regimes[name].push(metrics.mean_rank_ic);
    }
  }
  return {
    valid_fold_count: valid.length,
    mean_daily_rank_ic: mean(rankIc),
    median_fold_rank_ic: median(rankIc),
    worst_fold_rank_ic: rankIc.length ? Math.min(...rankIc) : null,
    positive_fold_ratio: rankIc.length ? rankIc.filter((value) => value > 0).length / rankIc.length : null,
    mean_top_bottom_spread: mean(spread),
    mean_top_excess_after_cost: mean(afterCost),
    mean_turnover: mean(turnover),
    mean_executable_excess: mean(executableExcess),
    regime_stability: Object.fromEntries(Object.entries(regimes).map(([name, values_]) => [name, {
      fold_count: values_.filter(Number.isFinite).length,
      mean_rank_ic: mean(values_),
      worst_rank_ic: values_.filter(Number.isFinite).length ? Math.min(...values_.filter(Number.isFinite)) : null
    }]))
  };
}

function qualifiesAgainstBaseline(summary, baseline) {
  const executableEvidenceAvailable =
    Number.isFinite(Number(summary.mean_executable_excess)) &&
    Number.isFinite(Number(baseline.mean_executable_excess));
  return (
    summary.valid_fold_count >= 3 &&
    Number(summary.mean_daily_rank_ic) > Number(baseline.mean_daily_rank_ic) &&
    Number(summary.mean_top_excess_after_cost) > Number(baseline.mean_top_excess_after_cost) &&
    (!executableEvidenceAvailable ||
      Number(summary.mean_executable_excess) > Number(baseline.mean_executable_excess)) &&
    Number(summary.worst_fold_rank_ic) >= -0.03
  );
}

function runCrossSectionalModelCompetition(dataset, folds, barsBySymbol = {}, options = {}) {
  const labelName = options.label_name || dataset.rank_label_name || "future_excess_rank_5d";
  const modelNames = ["ridge", "elastic_net", "lightgbm", "shallow_mlp"];
  const models = {};
  for (const model of modelNames) {
    const foldResults = [];
    for (const fold of folds) {
      const common = {
        feature_names: dataset.feature_names,
        label_name: labelName,
        rows: dataset.rows,
        splits: { train: fold.train, validation: fold.validation, test: fold.test },
        timeout_ms: options.timeout_ms || 180000
      };
      const output = model === "lightgbm"
        ? runLightgbm({ ...common, lightgbm: options.lightgbm || {}, use_optuna: false, save_model: false })
        : runSklearn({ ...common, model, task: labelName === dataset.classification_label_name ? "classification" : "regression" });
      const predictions = model === "lightgbm"
        ? output.metrics?.test?.predictions?.y_pred
        : output.predictions;
      if (!output.ok || !Array.isArray(predictions)) {
        foldResults.push({ fold: fold.fold, ok: false, error: output.error || "missing_predictions" });
        continue;
      }
      foldResults.push({
        fold: fold.fold,
        ok: true,
        test_start: fold.test_dates[0],
        test_end: fold.test_dates.at(-1),
        purge_dates: fold.purge_dates,
        statistical: evaluateCrossSectionalPredictions(dataset.rows, fold.test, predictions, options),
        executable: Object.keys(barsBySymbol).length
          ? evaluateExecutableRebalancePortfolio(dataset.rows, fold.test, predictions, barsBySymbol, options)
          : null,
        explainability: model === "lightgbm"
          ? { kind: "gain_importance", features: (output.feature_importance || []).slice(0, 15) }
          : { kind: output.explainable_baseline ? "standardized_coefficients" : "challenger_black_box", features: output.coefficients || [] }
      });
    }
    models[model] = {
      role: model === "ridge" || model === "elastic_net" ? "mandatory_explainable_baseline" : "challenger",
      summary: summarizeFolds(foldResults),
      folds: foldResults
    };
  }
  const baselines = [models.ridge, models.elastic_net].filter((entry) => entry.summary.valid_fold_count > 0);
  const bestBaseline = baselines.sort((a, b) => Number(b.summary.mean_daily_rank_ic) - Number(a.summary.mean_daily_rank_ic))[0];
  const eligible = bestBaseline
    ? ["lightgbm", "shallow_mlp"].filter((name) => qualifiesAgainstBaseline(models[name].summary, bestBaseline.summary))
    : [];
  const candidates = [
    ...(bestBaseline ? [Object.entries(models).find(([, value]) => value === bestBaseline)[0]] : []),
    ...eligible
  ];
  const winner = candidates.sort((a, b) =>
    Number(models[b].summary.mean_top_excess_after_cost) - Number(models[a].summary.mean_top_excess_after_cost)
  )[0] || null;
  return {
    schema: "ml_cross_sectional_model_competition.v1",
    feature_schema: options.feature_schema || "ml_features.v2",
    label_name: labelName,
    split_policy: "purged_walk_forward_by_unique_date",
    random_row_split: false,
    mandatory_baselines: ["ridge", "elastic_net"],
    challengers: ["lightgbm", "shallow_mlp"],
    models,
    selection: {
      winner,
      winner_role: "shadow",
      auto_promotion_allowed: false,
      challenger_must_beat_explainable_baseline: true,
      sealed_oos_required: true,
      human_review_required: true,
      promotion_status: "experimental_shadow"
    }
  };
}

module.exports = { runSklearn, summarizeFolds, qualifiesAgainstBaseline, runCrossSectionalModelCompetition };
