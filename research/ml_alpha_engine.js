/**
 * ML Alpha Engine — LightGBM regression for future_return_5d (BACKTEST / RESEARCH ONLY).
 */
const fs = require("fs");
const path = require("path");
const config = require("../config.json");
const { spawnPythonHeavySync } = require("./bridge");
const { resolveSymbolBarsForRange, resolveAlphaResearchWindow } = require("../data_provider");
const { getSentiment } = require("../sentiment_engine");
const { getStrategySignal } = require("../strategies");
const { corr, rank, round } = require("./utils");
const {
  buildMlFeatureMatrixForSymbol,
  buildCurrentOverlays,
  resolveMlTrainingPolicy,
  resolveTrainingFeatureNames
} = require("./ml_feature_builder");

const BANNER = "BACKTEST / RESEARCH ONLY";
const PYTHON_SCRIPT = path.join(__dirname, "ml_lgbm_runner.py");
const LOCAL_VENV_PYTHON = path.join(__dirname, "..", ".venv", "bin", "python");
const MIN_SAMPLES = 150;

function resolvePythonForMl() {
  if (process.env.PYTHON) return process.env.PYTHON;
  if (fs.existsSync(LOCAL_VENV_PYTHON)) return LOCAL_VENV_PYTHON;
  return "python3";
}

function resolveMlConfig(overrides = {}) {
  const base = config.ml_alpha || {};
  const o = overrides || {};
  const trainingPolicy = resolveMlTrainingPolicy(o);
  return {
    enabled: o.enabled !== undefined ? o.enabled === true : base.enabled !== false,
    forward_horizon: Number(o.forward_horizon ?? base.forward_horizon ?? 5),
    warmup_bars: Number(o.warmup_bars ?? base.warmup_bars ?? 80),
    train_pct: Number(o.train_pct ?? base.train_pct ?? 0.6),
    val_pct: Number(o.val_pct ?? base.val_pct ?? 0.2),
    embargo_rows: Number(o.embargo_rows ?? base.embargo_rows ?? 5),
    purge_rows: Number(o.purge_rows ?? base.purge_rows ?? o.forward_horizon ?? base.forward_horizon ?? 5),
    walk_forward_enabled: o.walk_forward_enabled !== undefined ? o.walk_forward_enabled === true : base.walk_forward_enabled !== false,
    walkforward_inner_val_pct: Number(o.walkforward_inner_val_pct ?? base.walkforward_inner_val_pct ?? 0.2),
    use_optuna: o.use_optuna === true || base.use_optuna === true,
    optuna_trials: Number(o.optuna_trials ?? base.optuna_trials ?? 50),
    lightgbm: { ...(base.lightgbm || {}), ...(o.lightgbm || {}) },
    save_model: o.save_model === true || base.save_model === true,
    interval_z: Number(o.interval_z ?? base.interval_z ?? 1.28),
    min_samples: Number(o.min_samples ?? base.min_samples ?? MIN_SAMPLES),
    minimum_quality_score: Number(o.minimum_quality_score ?? base.minimum_quality_score ?? 0.5),
    ...trainingPolicy
  };
}

/**
 * Chronological train/validation/test split with explicit label-horizon purge
 * and a separately recorded embargo. Schema: ml_split.v2
 *
 * Purge removes rows whose labels would overlap the next segment.
 * Embargo is an additional unused gap after purge (never aliased as purge).
 */
function chronologicalSplit(rowCount, options = {}) {
  const trainPct = Math.min(0.85, Math.max(0.4, Number(options.train_pct ?? 0.6)));
  const valPct = Math.min(0.35, Math.max(0.1, Number(options.val_pct ?? 0.2)));
  const embargo = Math.max(0, Number(options.embargo_rows ?? 5));
  const labelHorizon = Math.max(1, Number(options.max_label_forward_horizon ?? options.forward_horizon ?? 5));
  const requestedPurge = Number(options.purge_rows ?? labelHorizon);
  const purge = Math.max(labelHorizon, requestedPurge);

  const rawTrainEnd = Math.floor(rowCount * trainPct);
  const trainEnd = Math.max(0, rawTrainEnd - purge);
  const purgeStart = trainEnd;
  const purgeEnd = Math.min(rowCount, trainEnd + purge);
  const valStart = Math.min(rowCount, purgeEnd + embargo);
  const valEnd = Math.min(rowCount, valStart + Math.floor(rowCount * valPct));
  const postValPurgeStart = valEnd;
  const postValPurgeEnd = Math.min(rowCount, valEnd + purge);
  const testStart = Math.min(rowCount, postValPurgeEnd + embargo);

  if (testStart >= rowCount - 10 || valStart >= rowCount - 15 || trainEnd < 30) {
    return {
      usable: false,
      reason: "purge_or_embargo_consumes_splits",
      schema_version: "ml_split.v2",
      rowCount,
      trainEnd,
      valStart,
      testStart,
      purge_rows: purge,
      embargo_rows: embargo,
      max_label_forward_horizon: labelHorizon
    };
  }

  const train = [];
  const validation = [];
  const test = [];
  for (let i = 0; i < rowCount; i += 1) {
    if (i < trainEnd) train.push(i);
    else if (i >= valStart && i < valEnd) validation.push(i);
    else if (i >= testStart) test.push(i);
  }
  if (train.length < 30 || validation.length < 10 || test.length < 10) {
    return {
      usable: false,
      reason: "split_too_small",
      schema_version: "ml_split.v2",
      train: train.length,
      validation: validation.length,
      test: test.length,
      purge_rows: purge,
      embargo_rows: embargo,
      max_label_forward_horizon: labelHorizon
    };
  }

  const leakageCheck = {
    train_label_end_strictly_before_validation: trainEnd - 1 + labelHorizon < valStart,
    train_label_end_strictly_before_test: trainEnd - 1 + labelHorizon < testStart,
    validation_label_end_strictly_before_test: valEnd - 1 + labelHorizon < testStart,
    purge_covers_label_horizon: purge >= labelHorizon,
    embargo_separate_from_purge: true,
    max_label_forward_horizon: labelHorizon
  };

  return {
    usable: true,
    schema_version: "ml_split.v2",
    method: "chronological_purged_embargo_split",
    train,
    validation,
    test,
    train_start: 0,
    train_end: trainEnd - 1,
    purge_start: purgeStart,
    purge_end: purgeEnd - 1,
    purge_rows: purge,
    validation_start: valStart,
    validation_end: valEnd - 1,
    post_validation_purge_start: postValPurgeStart,
    post_validation_purge_end: postValPurgeEnd - 1,
    embargo_rows: embargo,
    test_start: testStart,
    test_end: rowCount - 1,
    max_label_forward_horizon: labelHorizon,
    train_pct: trainPct,
    val_pct: valPct,
    chronological_split: true,
    shuffle_used: false,
    sealed_role: "none",
    leakage_check: leakageCheck
  };
}

function splitTrainWithInnerValidation(trainIndices, options = {}) {
  const indices = [...trainIndices];
  const innerValPct = Math.min(0.4, Math.max(0.1, Number(options.inner_val_pct ?? 0.2)));
  const embargo = Math.max(0, Number(options.embargo_rows ?? 5));
  const labelHorizon = Math.max(1, Number(options.max_label_forward_horizon ?? options.forward_horizon ?? 5));
  const requestedPurge = Number(options.purge_rows ?? labelHorizon);
  const purge = Math.max(labelHorizon, requestedPurge);
  const n = indices.length;
  const innerValCount = Math.max(5, Math.floor(n * innerValPct));
  // Reserve purge + embargo between inner-train end and inner-validation start.
  const trainInnerEnd = n - innerValCount - purge - embargo;
  if (trainInnerEnd < 20) {
    return {
      usable: false,
      reason: "inner_split_too_small",
      schema_version: "ml_split.v2",
      train_inner: indices,
      validation_inner: [],
      train_n: indices.length,
      val_n: 0,
      purge_rows: purge,
      embargo_rows: embargo,
      max_label_forward_horizon: labelHorizon
    };
  }
  const train_inner = indices.slice(0, trainInnerEnd);
  const purge_inner = indices.slice(trainInnerEnd, trainInnerEnd + purge);
  const validation_inner = indices.slice(trainInnerEnd + purge + embargo);
  const lastTrainIdx = train_inner[train_inner.length - 1];
  const firstValIdx = validation_inner[0];
  return {
    usable: validation_inner.length >= 5,
    schema_version: "ml_split.v2",
    train_inner,
    validation_inner,
    train_n: train_inner.length,
    val_n: validation_inner.length,
    purge_rows: purge,
    purge_start: purge_inner[0] ?? null,
    purge_end: purge_inner[purge_inner.length - 1] ?? null,
    embargo_rows: embargo,
    max_label_forward_horizon: labelHorizon,
    inner_val_pct: innerValPct,
    leakage_check: {
      train_label_end_strictly_before_validation:
        Number.isFinite(lastTrainIdx) && Number.isFinite(firstValIdx)
          ? lastTrainIdx + labelHorizon < firstValIdx
          : false,
      purge_covers_label_horizon: purge >= labelHorizon,
      embargo_separate_from_purge: true
    }
  };
}

function runLightgbm(payload) {
  const timeoutMs = Math.max(1000, Number(payload?.timeout_ms ?? 120000));
  return spawnPythonHeavySync(
    "ml_alpha_lightgbm",
    resolvePythonForMl(),
    PYTHON_SCRIPT,
    payload,
    { timeout_ms: timeoutMs, maxBuffer: 16 * 1024 * 1024 }
  );
}

function regressionMetrics(yTrue, yPred) {
  if (!yTrue.length || yTrue.length !== yPred.length) {
    return { rmse: null, mae: null, r2: null, rank_ic: null, n: 0 };
  }
  const n = yTrue.length;
  let sse = 0;
  let sae = 0;
  const meanY = yTrue.reduce((a, b) => a + b, 0) / n;
  let sst = 0;
  for (let i = 0; i < n; i += 1) {
    const e = yTrue[i] - yPred[i];
    sse += e * e;
    sae += Math.abs(e);
    sst += (yTrue[i] - meanY) ** 2;
  }
  const rmse = Math.sqrt(sse / n);
  const mae = sae / n;
  const r2 = sst > 1e-12 ? 1 - sse / sst : null;
  const rankIc = corr(rank(yPred), rank(yTrue));
  return {
    rmse: round(rmse, 8),
    mae: round(mae, 8),
    r2: r2 != null ? round(r2, 6) : null,
    rank_ic: rankIc != null ? round(rankIc, 6) : null,
    n
  };
}

function directionMetrics(yTrue, yPred) {
  let correct = 0;
  let n = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let hitPositive = 0;
  let countPredPositive = 0;
  let sumReturnWhenPredPositive = 0;

  for (let i = 0; i < yTrue.length; i += 1) {
    const yt = yTrue[i];
    const yp = yPred[i];
    if (!Number.isFinite(yt) || !Number.isFinite(yp)) continue;
    const actualUp = yt > 0;
    const predUp = yp > 0;
    n += 1;
    if (actualUp === predUp) correct += 1;
    if (predUp && actualUp) tp += 1;
    if (predUp && !actualUp) fp += 1;
    if (!predUp && actualUp) fn += 1;
    if (predUp) {
      countPredPositive += 1;
      if (actualUp) hitPositive += 1;
      sumReturnWhenPredPositive += yt;
    }
  }

  return {
    direction_accuracy: n ? round(correct / n, 6) : null,
    precision_positive: tp + fp ? round(tp / (tp + fp), 6) : null,
    recall_positive: tp + fn ? round(tp / (tp + fn), 6) : null,
    hit_rate_when_pred_positive: countPredPositive ? round(hitPositive / countPredPositive, 6) : null,
    avg_return_when_pred_positive: countPredPositive
      ? round(sumReturnWhenPredPositive / countPredPositive, 8)
      : null,
    n
  };
}

function enrichMetricsWithDirection(metricsBlock) {
  if (!metricsBlock?.predictions?.y_true || !metricsBlock?.predictions?.y_pred) return metricsBlock;
  return {
    ...metricsBlock,
    ...directionMetrics(metricsBlock.predictions.y_true, metricsBlock.predictions.y_pred)
  };
}

function fitLinearCalibration(x, y) {
  const n = x.length;
  if (n < 5) return { a: 0, b: 0, usable: false };
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += x[i];
    sumY += y[i];
    sumXX += x[i] * x[i];
    sumXY += x[i] * y[i];
  }
  const denom = n * sumXX - sumX * sumX;
  if (Math.abs(denom) < 1e-12) return { a: 0, b: sumY / n, usable: false };
  const a = (n * sumXY - sumX * sumY) / denom;
  const b = (sumY - a * sumX) / n;
  return { a: round(a, 8), b: round(b, 8), usable: true };
}

function collectSplitLabels(matrix, indices) {
  const y = [];
  for (const idx of indices) {
    const v = matrix.rows[idx].future_return_5d;
    if (Number.isFinite(v)) y.push(v);
  }
  return y;
}

function buildMultiFactorScores(bars, matrixRows) {
  const scores = [];
  for (const row of matrixRows) {
    const slice = bars.slice(0, row.index + 1);
    const sig = getStrategySignal("multi_factor", slice, "ml_benchmark");
    const composite = sig?.details?.composite_score;
    scores.push(Number.isFinite(composite) ? composite : null);
  }
  return scores;
}

function benchmarkMultiFactor(matrix, bars, split) {
  const composites = buildMultiFactorScores(bars, matrix.rows);
  const valX = [];
  const valY = [];
  const testX = [];
  const testY = [];
  for (const idx of split.validation) {
    const c = composites[idx];
    const y = matrix.rows[idx].future_return_5d;
    if (Number.isFinite(c) && Number.isFinite(y)) {
      valX.push((c - 50) / 50);
      valY.push(y);
    }
  }
  for (const idx of split.test) {
    const c = composites[idx];
    const y = matrix.rows[idx].future_return_5d;
    if (Number.isFinite(c) && Number.isFinite(y)) {
      testX.push((c - 50) / 50);
      testY.push(y);
    }
  }
  const cal = fitLinearCalibration(valX, valY);
  const testPred = testX.map((x) => (cal.usable ? cal.a * x + cal.b : x * 0.01));
  const mfMetrics = regressionMetrics(testY, testPred);
  return {
    multi_factor: {
      ...mfMetrics,
      ...directionMetrics(testY, testPred),
      calibration: cal
    },
    composite_scores: composites
  };
}

function benchmarkSimpleBaselines(matrix, split) {
  const trainY = collectSplitLabels(matrix, split.train);
  const valY = collectSplitLabels(matrix, split.validation);
  const testY = [];
  const testIdx = [];
  for (const idx of split.test) {
    const y = matrix.rows[idx].future_return_5d;
    if (Number.isFinite(y)) {
      testY.push(y);
      testIdx.push(idx);
    }
  }
  if (!testY.length) {
    return { usable: false, reason: "no_test_labels" };
  }

  const trainMean = trainY.length ? trainY.reduce((a, b) => a + b, 0) / trainY.length : 0;
  const zeroPred = testY.map(() => 0);
  const meanPred = testY.map(() => trainMean);

  const valMomX = [];
  const valMomY = [];
  const testMomX = [];
  const testMomY = [];
  for (const idx of split.validation) {
    const mom = matrix.rows[idx].momentum_20;
    const y = matrix.rows[idx].future_return_5d;
    if (Number.isFinite(mom) && Number.isFinite(y)) {
      valMomX.push(mom);
      valMomY.push(y);
    }
  }
  for (let i = 0; i < testIdx.length; i += 1) {
    const idx = testIdx[i];
    const mom = matrix.rows[idx].momentum_20;
    const y = testY[i];
    if (Number.isFinite(mom) && Number.isFinite(y)) {
      testMomX.push(mom);
      testMomY.push(y);
    }
  }
  const momCal = fitLinearCalibration(valMomX, valMomY);
  const momPred = testMomX.map((x) => (momCal.usable ? momCal.a * x + momCal.b : x));

  const zero = regressionMetrics(testY, zeroPred);
  const histMean = regressionMetrics(testY, meanPred);
  const naiveMom = regressionMetrics(testMomY, momPred);

  return {
    usable: true,
    zero_return: { ...zero, ...directionMetrics(testY, zeroPred) },
    historical_mean_return: { ...histMean, ...directionMetrics(testY, meanPred), train_mean: round(trainMean, 8) },
    naive_momentum: {
      ...naiveMom,
      ...directionMetrics(testMomY, momPred),
      calibration: momCal
    }
  };
}

function aggregateFeatureImportance(importanceLists) {
  const buckets = {};
  for (const list of importanceLists || []) {
    for (const item of list || []) {
      if (!item?.feature) continue;
      if (!buckets[item.feature]) buckets[item.feature] = { gain: [], split: [] };
      buckets[item.feature].gain.push(Number(item.gain) || 0);
      buckets[item.feature].split.push(Number(item.split) || 0);
    }
  }
  return Object.entries(buckets)
    .map(([feature, v]) => ({
      feature,
      avg_gain: round(v.gain.reduce((a, b) => a + b, 0) / v.gain.length, 6),
      avg_split: round(v.split.reduce((a, b) => a + b, 0) / v.split.length, 2),
      window_count: v.gain.length
    }))
    .sort((a, b) => b.avg_gain - a.avg_gain);
}

function getTopFeaturesFromImportance(importance, n = 10) {
  return (importance || []).slice(0, n).map((x) => x.feature);
}

function buildLeakageCheck(cfg, matrix, split) {
  const labelHorizon = Number(
    split?.max_label_forward_horizon ?? cfg.forward_horizon ?? matrix.forward_horizon ?? 5
  );
  const splitLeak = split?.leakage_check || {};
  return {
    schema_version: "ml_leakage_check.v2",
    uses_current_fundamentals_in_training: cfg.historical_training_use_fundamentals === true,
    uses_recent_news_in_training: cfg.historical_training_use_sentiment === true,
    static_fundamentals_backfill_allowed: false,
    chronological_split: split?.chronological_split !== false,
    purge_rows: split?.purge_rows ?? null,
    embargo_rows: split?.embargo_rows ?? cfg.embargo_rows,
    max_label_forward_horizon: labelHorizon,
    purge_covers_label_horizon: splitLeak.purge_covers_label_horizon ?? null,
    embargo_separate_from_purge: splitLeak.embargo_separate_from_purge ?? true,
    train_label_end_strictly_before_validation:
      splitLeak.train_label_end_strictly_before_validation ?? null,
    train_label_end_strictly_before_test: splitLeak.train_label_end_strictly_before_test ?? null,
    shuffle_used: false,
    training_feature_names: matrix.training_feature_names,
    excluded_from_training: matrix.missing_features || []
  };
}

function computeModelQualityScore(ctx) {
  const { lgbm, walkForward } = ctx;
  const valMetrics = lgbm.metrics?.validation || {};
  const valR2 = valMetrics.r2;
  const valRmse = valMetrics.rmse;
  const pred = lgbm.latest_prediction?.predicted_return_5d ?? null;

  let score = 0.5;
  if (Number.isFinite(valR2) && valR2 > 0) {
    score = Math.min(0.95, 0.45 + valR2 * 0.5);
  }
  if (walkForward?.summary?.avg_test_r2 != null && walkForward.summary.avg_test_r2 > 0) {
    score = round((score + Math.min(0.9, 0.4 + walkForward.summary.avg_test_r2 * 0.45)) / 2, 4);
  }
  if (Number.isFinite(valRmse) && Number.isFinite(pred)) {
    const denom = Math.max(Math.abs(pred), valRmse, 1e-6);
    score = round(Math.min(0.95, score * (1 - Math.min(1, valRmse / denom) * 0.35)), 4);
  }
  return score;
}

function runWalkForward(matrix, bars, cfg) {
  const wf = config.walkforward || {};
  if (!cfg.walk_forward_enabled || wf.enabled === false) {
    return { enabled: false, reason: "disabled", schema_version: "ml_walk_forward.v2" };
  }
  const trainDays = Number(wf.train_days || 120);
  const testDays = Number(wf.test_days || 30);
  const stepDays = Number(wf.step_days || 30);
  const labelHorizon = Math.max(1, Number(cfg.forward_horizon || matrix.forward_horizon || 5));
  const purgeRows = Math.max(labelHorizon, Number(cfg.purge_rows ?? labelHorizon));
  const embargoRows = Math.max(0, Number(cfg.embargo_rows ?? 5));
  const rows = matrix.rows;
  const featureNames = matrix.training_feature_names;
  if (rows.length < trainDays + purgeRows + embargoRows + testDays + 20) {
    return {
      enabled: true,
      reason: "insufficient_rows",
      schema_version: "ml_walk_forward.v2",
      segments: [],
      max_label_forward_horizon: labelHorizon,
      purge_rows: purgeRows,
      embargo_rows: embargoRows
    };
  }

  const segments = [];
  const segmentImportance = [];
  for (let start = trainDays; start + testDays <= rows.length; start += stepDays) {
    const trainContextIdx = Array.from({ length: trainDays }, (_, i) => start - trainDays + i);
    const purgeStartIdx = Math.max(0, start - purgeRows);
    const purgedTrainIdx = trainContextIdx.slice(0, Math.max(0, trainContextIdx.length - purgeRows));
    const testIdx = Array.from({ length: testDays }, (_, i) => start + i);
    // Embargo: skip rows immediately before the OOS test window that sit after purge.
    const embargoPad = Math.min(embargoRows, purgedTrainIdx.length);
    const trainIdx = purgedTrainIdx.slice(0, Math.max(0, purgedTrainIdx.length - embargoPad));
    const inner = splitTrainWithInnerValidation(trainIdx, {
      inner_val_pct: cfg.walkforward_inner_val_pct,
      embargo_rows: embargoRows,
      purge_rows: purgeRows,
      max_label_forward_horizon: labelHorizon,
      forward_horizon: labelHorizon
    });

    const effectiveTrain = inner.usable ? inner.train_inner : trainIdx;
    const effectiveVal = inner.usable ? inner.validation_inner : [];
    const lastTrain = effectiveTrain[effectiveTrain.length - 1];
    const firstTest = testIdx[0];
    const leakageCheck = {
      train_label_end_strictly_before_test:
        Number.isFinite(lastTrain) && Number.isFinite(firstTest)
          ? lastTrain + labelHorizon < firstTest
          : false,
      purge_covers_label_horizon: purgeRows >= labelHorizon,
      embargo_separate_from_purge: true,
      max_label_forward_horizon: labelHorizon
    };

    const payload = {
      feature_names: featureNames,
      rows,
      splits: {
        train: effectiveTrain,
        validation: effectiveVal,
        test: testIdx
      },
      lightgbm: cfg.lightgbm,
      use_optuna: cfg.use_optuna,
      optuna_trials: cfg.optuna_trials,
      save_model: false,
      explain: false
    };
    const out = runLightgbm(payload);
    const trainStartDate = rows[effectiveTrain[0]]?.date || rows[trainContextIdx[0]]?.date;
    const trainEndDate = rows[effectiveTrain[effectiveTrain.length - 1]]?.date || null;
    const purgeStartDate = rows[purgeStartIdx]?.date || null;
    const purgeEndDate = rows[start - 1]?.date || null;
    const testStartDate = rows[testIdx[0]]?.date;
    const testEndDate = rows[testIdx[testIdx.length - 1]]?.date;
    if (!out.ok) {
      segments.push({
        train_start: trainStartDate,
        train_end: trainEndDate,
        purge_start: purgeStartDate,
        purge_end: purgeEndDate,
        purge_rows: purgeRows,
        validation_start: effectiveVal.length ? rows[effectiveVal[0]]?.date : null,
        validation_end: effectiveVal.length ? rows[effectiveVal[effectiveVal.length - 1]]?.date : null,
        embargo_rows: embargoRows,
        test_start: testStartDate,
        test_end: testEndDate,
        max_label_forward_horizon: labelHorizon,
        leakage_check: leakageCheck,
        train_n: effectiveTrain.length,
        val_n: effectiveVal.length,
        test_n: testIdx.length,
        error: out.error
      });
      continue;
    }
    const m = out.metrics?.test || {};
    if (out.feature_importance?.length) segmentImportance.push(out.feature_importance);
    segments.push({
      train_start: trainStartDate,
      train_end: trainEndDate,
      purge_start: purgeStartDate,
      purge_end: purgeEndDate,
      purge_rows: purgeRows,
      validation_start: effectiveVal.length ? rows[effectiveVal[0]]?.date : null,
      validation_end: effectiveVal.length ? rows[effectiveVal[effectiveVal.length - 1]]?.date : null,
      embargo_rows: embargoRows,
      test_start: testStartDate,
      test_end: testEndDate,
      max_label_forward_horizon: labelHorizon,
      leakage_check: leakageCheck,
      train_n: effectiveTrain.length,
      val_n: effectiveVal.length,
      test_n: m.n ?? testIdx.length,
      best_iteration: out.best_iteration ?? null,
      test_rmse: m.rmse,
      test_mae: m.mae,
      test_r2: m.r2,
      top_features: getTopFeaturesFromImportance(out.feature_importance, 5)
    });
  }

  const valid = segments.filter((s) => Number.isFinite(s.test_rmse));
  const avg = (key) =>
    valid.length ? round(valid.reduce((a, s) => a + s[key], 0) / valid.length, 6) : null;
  const wfImportance = aggregateFeatureImportance(segmentImportance);
  const foldStability = computeFoldImportanceStability(segmentImportance);

  return {
    enabled: true,
    schema_version: "ml_walk_forward.v2",
    method: "purged_embargo_walk_forward",
    train_days: trainDays,
    test_days: testDays,
    step_days: stepDays,
    purge_rows: purgeRows,
    embargo_rows: embargoRows,
    max_label_forward_horizon: labelHorizon,
    inner_val_pct: cfg.walkforward_inner_val_pct,
    segments,
    feature_importance_by_window: segmentImportance.length,
    fold_importance_stability: foldStability,
    summary: {
      segment_count: segments.length,
      valid_segment_count: valid.length,
      avg_test_rmse: avg("test_rmse"),
      avg_test_mae: avg("test_mae"),
      avg_test_r2: avg("test_r2"),
      aggregate_feature_importance: wfImportance.slice(0, 20),
      top_features_avg_gain: wfImportance.slice(0, 10).map((x) => x.feature),
      leakage_folds_passed: segments.filter((s) => s.leakage_check?.train_label_end_strictly_before_test).length
    }
  };
}

function computeFoldImportanceStability(importanceLists) {
  if (!importanceLists || importanceLists.length < 2) {
    return { available: false, reason: "insufficient_folds", features: [] };
  }
  const ranks = {};
  importanceLists.forEach((list, foldIdx) => {
    (list || []).forEach((item, rank) => {
      if (!item?.feature) return;
      if (!ranks[item.feature]) ranks[item.feature] = [];
      ranks[item.feature].push({ fold: foldIdx, rank, gain: Number(item.gain) || 0 });
    });
  });
  const features = Object.entries(ranks)
    .map(([feature, rows]) => {
      const gains = rows.map((r) => r.gain);
      const mean = gains.reduce((a, b) => a + b, 0) / gains.length;
      const variance =
        gains.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, gains.length);
      const cv = mean > 0 ? Math.sqrt(variance) / mean : null;
      return {
        feature,
        fold_coverage: rows.length / importanceLists.length,
        mean_gain: round(mean, 6),
        coefficient_of_variation: cv == null ? null : round(cv, 6),
        unstable: cv != null && cv > 1.0
      };
    })
    .sort((a, b) => (b.mean_gain || 0) - (a.mean_gain || 0));
  return {
    available: true,
    fold_count: importanceLists.length,
    unstable_features: features.filter((f) => f.unstable).map((f) => f.feature).slice(0, 10),
    features: features.slice(0, 30)
  };
}

/**
 * Prefer TreeSHAP / pred_contrib directions. Never infer direction from the
 * raw feature value sign — that is not a model attribution.
 */
function buildPrimaryDrivers(featureImportance, latestFeatures, explainability) {
  const local = explainability?.local_latest;
  if (local?.available && Array.isArray(local.contributions) && local.contributions.length) {
    return local.contributions.slice(0, 5).map((item) => ({
      feature: item.feature,
      contribution: item.contribution,
      current_value: item.feature_value,
      direction: item.direction,
      attribution_method: local.method || "pred_contrib"
    }));
  }
  const top = (featureImportance || []).slice(0, 5);
  return top.map((item) => ({
    feature: item.feature,
    importance_gain: item.gain,
    gain_pct: item.gain_pct,
    current_value: latestFeatures ? latestFeatures[item.feature] : null,
    direction: null,
    attribution_method: "gain_only_no_local_direction",
    direction_unavailable_reason: explainability?.available === false
      ? explainability.reason || "explainability_unavailable"
      : "local_pred_contrib_missing"
  }));
}

function buildExplainabilityCompact(explainability) {
  if (!explainability || explainability.available === false) {
    return {
      available: false,
      reason: explainability?.reason || "explainability_unavailable",
      schema_version: "explainability.v1"
    };
  }
  const local = explainability.local_latest || {};
  return {
    available: true,
    schema_version: "explainability.v1",
    method: explainability.global?.method || local.method || "pred_contrib",
    top_features: (explainability.global?.top_features || []).slice(0, 8),
    unstable_features: (explainability.global?.unstable_features || []).slice(0, 8),
    local_latest: local.available
      ? {
          symbol: local.symbol,
          prediction_date: local.prediction_date,
          predicted_return: local.predicted_return,
          baseline_value: local.baseline_value,
          contribution_sum: local.contribution_sum,
          reconstruction_error: local.reconstruction_error,
          top_positive_drivers: (local.top_positive_drivers || []).slice(0, 5),
          top_negative_drivers: (local.top_negative_drivers || []).slice(0, 5)
        }
      : { available: false, reason: local.reason || "local_unavailable" }
  };
}

function buildMlExperimentArtifact(ctx) {
  const {
    symbol,
    matrix,
    cfg,
    split,
    lgbm,
    walkForward,
    leakageCheck,
    benchmarkReport,
    prediction_report,
    resolved,
    dr,
    durationMs
  } = ctx;
  const crypto = require("crypto");
  const featureNames = matrix.training_feature_names || [];
  const schemaHash = crypto
    .createHash("sha256")
    .update(JSON.stringify({ version: matrix.feature_schema_version, featureNames, params: cfg.lightgbm || {} }))
    .digest("hex");
  const parameterHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(cfg.lightgbm || {}))
    .digest("hex");
  return {
    schema_version: "ml_experiment.v1",
    experiment_id: `ml_alpha:${symbol}`,
    run_id: crypto
      .createHash("sha256")
      .update(`${symbol}|${dr?.startDate}|${dr?.endDate}|${schemaHash}|${parameterHash}|${Date.now()}`)
      .digest("hex")
      .slice(0, 16),
    parent_run_id: null,
    tool: "ml_alpha",
    symbol,
    universe: [symbol],
    created_at: new Date().toISOString(),
    duration_ms: durationMs ?? null,
    status: "succeeded",
    dataset: {
      source: resolved?.source || null,
      date_range: dr || null,
      symbol_count: 1,
      row_count: matrix.n_rows,
      dataset_hash: crypto
        .createHash("sha256")
        .update(JSON.stringify((matrix.rows || []).map((r) => [r.date, r.close, r.future_return_5d])))
        .digest("hex")
        .slice(0, 16),
      price_semantics: resolved?.price_semantics || null,
      data_quality: resolved?.quality || null
    },
    feature_schema: {
      version: matrix.feature_schema_version || null,
      feature_names: featureNames,
      feature_parameters: { warmup_bars: matrix.warmup_bars, forward_horizon: matrix.forward_horizon },
      schema_hash: schemaHash
    },
    label: {
      name: "future_return_5d",
      forward_horizon: cfg.forward_horizon
    },
    split_protocol: {
      method: split?.method || "chronological_purged_embargo_split",
      schema_version: split?.schema_version || "ml_split.v2",
      train: { n: split?.train?.length, start: split?.train_start, end: split?.train_end },
      validation: { n: split?.validation?.length, start: split?.validation_start, end: split?.validation_end },
      purge: { rows: split?.purge_rows, start: split?.purge_start, end: split?.purge_end },
      embargo: { rows: split?.embargo_rows },
      OOS: { n: split?.test?.length, start: split?.test_start, end: split?.test_end },
      sealed_role: split?.sealed_role || "none",
      max_label_forward_horizon: split?.max_label_forward_horizon
    },
    model: {
      family: "lightgbm_regressor",
      parameters: cfg.lightgbm || {},
      parameter_hash: parameterHash,
      seed: cfg.lightgbm?.seed ?? 42,
      best_iteration: lgbm.best_iteration ?? null,
      model_hash: lgbm.model_path ? null : null
    },
    metrics: {
      train: lgbm.metrics?.train || null,
      validation: lgbm.metrics?.validation || null,
      OOS: lgbm.metrics?.test || null,
      per_fold: (walkForward?.segments || []).map((s) => ({
        test_start: s.test_start,
        test_end: s.test_end,
        test_r2: s.test_r2,
        test_rmse: s.test_rmse,
        leakage_check: s.leakage_check
      }))
    },
    benchmark: benchmarkReport || null,
    prediction_report: {
      predicted_return_5d: prediction_report?.predicted_return_5d ?? null,
      model_quality_score: prediction_report?.model_quality_score ?? null,
      as_of_date: prediction_report?.as_of_date ?? null,
      quality_gate: prediction_report?.quality_gate || null
    },
    explainability: prediction_report?.explainability_compact || prediction_report?.explainability || null,
    artifacts: {
      model_path: lgbm.model_path || null
    },
    warnings: [
      matrix.degraded ? "feature_matrix_degraded" : null,
      prediction_report?.quality_gate?.accepted === false ? "model_quality_gate_rejected" : null,
      prediction_report?.explainability?.available === false
        ? `explainability_unavailable:${prediction_report.explainability.reason || "unknown"}`
        : null
    ].filter(Boolean),
    leakage_checks: leakageCheck,
    registry_status: prediction_report?.quality_gate?.accepted ? "experimental_shadow" : "quality_rejected",
    provenance: {
      engine: "Gabriella",
      skill: "ashare_trading_agent",
      advisory_only: true,
      not_a_trade_signal: true
    }
  };
}

function buildBenchmarkReport(mlTest, benchmark, simpleBaselines) {
  const mfTest = benchmark?.multi_factor || {};
  const deltaR2MlVsMf =
    mlTest.r2 != null && mfTest.r2 != null ? round(mlTest.r2 - mfTest.r2, 6) : null;

  const beats = {};
  if (mlTest.r2 != null) {
    for (const [name, block] of Object.entries(simpleBaselines || {})) {
      if (name === "usable" || name === "reason" || !Number.isFinite(Number(block?.r2))) continue;
      beats[name] = mlTest.r2 > block.r2;
    }
    if (mfTest.r2 != null) beats.multi_factor = mlTest.r2 > mfTest.r2;
  }

  return {
    multi_factor_vs_ml: {
      ml: mlTest,
      multi_factor: mfTest,
      delta_r2: deltaR2MlVsMf
    },
    simple_baselines: simpleBaselines?.usable === false ? simpleBaselines : {
      zero_return: simpleBaselines.zero_return,
      historical_mean_return: simpleBaselines.historical_mean_return,
      naive_momentum: simpleBaselines.naive_momentum
    },
    ml_beats_baselines: beats
  };
}

function buildMlQualityGate(ctx = {}) {
  const prediction = ctx.predictionReport || {};
  const test = prediction.metrics?.test || ctx.testMetrics || {};
  const validation = prediction.metrics?.validation || ctx.validationMetrics || {};
  const walkForward = prediction.walk_forward_summary || ctx.walkForward?.summary || null;
  const benchmark = prediction.benchmark || ctx.benchmarkReport || {};
  const leakage = prediction.leakage_check || ctx.leakageCheck || {};
  const quality = Number(prediction.model_quality_score ?? ctx.modelQualityScore);
  const minimumQuality = Number(ctx.minimumQualityScore ?? 0.5);
  const failures = [];
  const missing = [];

  if (!Number.isFinite(Number(test.r2))) missing.push("test_r2_missing");
  else if (Number(test.r2) <= 0) failures.push("test_r2_not_positive");
  if (!Number.isFinite(Number(validation.r2))) missing.push("validation_r2_missing");
  else if (Number(validation.r2) <= 0) failures.push("validation_r2_not_positive");
  if (!Number.isFinite(quality)) missing.push("model_quality_score_missing");
  else if (quality < minimumQuality) failures.push("model_quality_below_threshold");

  if (!walkForward || !Number.isFinite(Number(walkForward.avg_test_r2))) {
    missing.push("walk_forward_r2_missing");
  } else if (Number(walkForward.avg_test_r2) <= 0) {
    failures.push("walk_forward_r2_not_positive");
  }

  const directionAccuracy = Number(test.direction_accuracy);
  if (!Number.isFinite(directionAccuracy)) missing.push("direction_accuracy_missing");
  else if (directionAccuracy < 0.5) failures.push("direction_accuracy_below_random");

  const beats = benchmark.ml_beats_baselines || {};
  const availableBaselines = Object.entries(beats).filter(([, value]) => typeof value === "boolean");
  if (!availableBaselines.length) missing.push("baseline_comparison_missing");
  for (const [name, passed] of availableBaselines) {
    if (!passed) failures.push(`does_not_beat_baseline:${name}`);
  }

  for (const field of [
    "purge_covers_label_horizon",
    "embargo_separate_from_purge",
    "train_label_end_strictly_before_validation",
    "train_label_end_strictly_before_test"
  ]) {
    if (leakage[field] === false) failures.push(`leakage_check_failed:${field}`);
    else if (leakage[field] !== true) missing.push(`leakage_check_missing:${field}`);
  }

  const qualityStatus = failures.length
    ? "rejected"
    : missing.length
      ? "insufficient_evidence"
      : "accepted_shadow";
  const accepted = qualityStatus === "accepted_shadow";
  return {
    schema_version: "ml_quality_gate.v1",
    execution_status: "succeeded",
    governance_mode: "shadow",
    quality_status: qualityStatus,
    accepted,
    minimum_quality_score: minimumQuality,
    validation_failures: failures,
    missing_evidence: missing,
    forecast_display_allowed: true,
    forecast_must_be_labelled_untrusted: !accepted,
    research_ranking_eligible: accepted,
    analytic_weight_eligible: accepted,
    backtest_decision_eligible: false,
    scanner_score_eligible: false,
    live_or_paper_execution_eligible: false,
    interpretation: accepted
      ? "Model passed the current shadow research gate; forecast remains advisory and cannot drive orders or backtest decisions."
      : "Model execution completed, but predictive quality is rejected or incomplete. Preserve metrics as evidence; do not use the forecast for ranking, weights, backtests, or orders."
  };
}

function buildPredictionReport(ctx) {
  const {
    symbol,
    matrix,
    lgbm,
    split,
    benchmarkReport,
    walkForward,
    cfg,
    overlays,
    leakageCheck
  } = ctx;
  const latest = lgbm.latest_prediction;
  const valMetrics = enrichMetricsWithDirection(lgbm.metrics?.validation || {});
  const testMetrics = enrichMetricsWithDirection(lgbm.metrics?.test || {});
  const pred = latest?.predicted_return_5d ?? null;
  const residualStd = lgbm.val_residual_std || valMetrics.rmse || 0.02;
  const z = cfg.interval_z;
  const modelQualityScore = computeModelQualityScore({ lgbm, walkForward });
  const explainability = normalizeExplainability(lgbm.explainability, {
    symbol,
    walkForward,
    featureImportance: lgbm.feature_importance,
    testMetrics
  });
  const qualityGate = buildMlQualityGate({
    modelQualityScore,
    testMetrics,
    validationMetrics: valMetrics,
    walkForward,
    benchmarkReport,
    leakageCheck,
    minimumQualityScore: cfg.minimum_quality_score ?? 0.5
  });

  const interval =
    Number.isFinite(pred)
      ? {
          low: round(pred - z * residualStd, 6),
          high: round(pred + z * residualStd, 6),
          level: 0.8
        }
      : null;

  return {
    banner: BANNER,
    simulation_only: true,
    symbol,
    as_of_date: latest?.date || matrix.rows[matrix.rows.length - 1]?.date,
    predicted_return_5d: pred,
    predicted_return_5d_pct: Number.isFinite(pred) ? `${(pred * 100).toFixed(2)}%` : null,
    model_quality_score: Number.isFinite(pred) ? modelQualityScore : null,
    confidence: Number.isFinite(pred) ? modelQualityScore : null,
    confidence_is_quality_score: true,
    quality_gate: qualityGate,
    prediction_interval: interval,
    primary_drivers: buildPrimaryDrivers(lgbm.feature_importance, latest?.features, explainability),
    explainability,
    explainability_compact: buildExplainabilityCompact(explainability),
    metrics: {
      train: enrichMetricsWithDirection(lgbm.metrics?.train || {}),
      validation: valMetrics,
      test: testMetrics
    },
    direction_metrics: {
      test: {
        direction_accuracy: testMetrics.direction_accuracy,
        precision_positive: testMetrics.precision_positive,
        recall_positive: testMetrics.recall_positive,
        hit_rate_when_pred_positive: testMetrics.hit_rate_when_pred_positive,
        avg_return_when_pred_positive: testMetrics.avg_return_when_pred_positive
      }
    },
    feature_importance: lgbm.feature_importance,
    top_features: getTopFeaturesFromImportance(lgbm.feature_importance, 10),
    walk_forward_summary: walkForward?.summary || null,
    optuna: lgbm.optuna || { used: false },
    benchmark: benchmarkReport,
    leakage_check: leakageCheck,
    current_fundamentals_overlay: overlays?.current_fundamentals_overlay || null,
    current_sentiment_overlay: overlays?.current_sentiment_overlay || null,
    split: {
      schema_version: split.schema_version || "ml_split.v2",
      method: split.method || null,
      train_n: split.train.length,
      validation_n: split.validation.length,
      test_n: split.test.length,
      purge_rows: split.purge_rows ?? null,
      embargo_rows: split.embargo_rows,
      max_label_forward_horizon: split.max_label_forward_horizon ?? cfg.forward_horizon,
      chronological_split: true,
      shuffle_used: false,
      leakage_check: split.leakage_check || null
    },
    training_feature_names: matrix.training_feature_names,
    feature_schema_version: matrix.feature_schema_version || null,
    legacy_technical_features: matrix.legacy_technical_features || [],
    degraded: matrix.degraded,
    missing_features: matrix.missing_features,
    disclaimer: "Research-only return forecast; not a trade signal. model_quality_score is not upside probability. ML remains advisory/shadow."
  };
}

function normalizeExplainability(raw, ctx = {}) {
  if (!raw || raw.available === false) {
    return {
      available: false,
      schema_version: "explainability.v1",
      reason: raw?.reason || "pred_contrib_not_returned",
      detail: raw?.detail || null
    };
  }
  const global = raw.global || {};
  const local = raw.local_latest || {};
  const foldStability = ctx.walkForward?.fold_importance_stability || null;
  return {
    available: true,
    schema_version: "explainability.v1",
    global: {
      method: global.method || "pred_contrib",
      feature_importance_gain: ctx.featureImportance || global.feature_importance_gain || [],
      feature_importance_split: global.feature_importance_split || [],
      mean_abs_contribution: global.mean_abs_contribution || [],
      contribution_distribution: global.contribution_distribution || null,
      fold_importance_stability: foldStability,
      regime_importance_stability: global.regime_importance_stability || {
        available: false,
        reason: "regime_tagged_importance_not_computed"
      },
      top_features: global.top_features || getTopFeaturesFromImportance(ctx.featureImportance, 10),
      unstable_features: foldStability?.unstable_features || global.unstable_features || []
    },
    local_latest: local.available === false
      ? { available: false, reason: local.reason || "local_unavailable" }
      : {
          available: true,
          method: local.method || "pred_contrib",
          symbol: ctx.symbol || local.symbol || null,
          prediction_date: local.prediction_date,
          predicted_return: local.predicted_return,
          baseline_value: local.baseline_value,
          contributions: local.contributions || [],
          contribution_sum: local.contribution_sum,
          reconstruction_error: local.reconstruction_error,
          top_positive_drivers: local.top_positive_drivers || [],
          top_negative_drivers: local.top_negative_drivers || []
        },
    validation: {
      prediction_vs_actual: ctx.testMetrics?.predictions
        ? {
            dates: (ctx.testMetrics.predictions.dates || []).slice(-60),
            y_true: (ctx.testMetrics.predictions.y_true || []).slice(-60),
            y_pred: (ctx.testMetrics.predictions.y_pred || []).slice(-60)
          }
        : null,
      residuals: ctx.testMetrics?.predictions?.residuals
        ? ctx.testMetrics.predictions.residuals.slice(-60)
        : null,
      residual_distribution: raw.validation?.residual_distribution || null,
      residual_by_time: raw.validation?.residual_by_time || null,
      residual_by_regime: {
        available: false,
        reason: "regime_residual_segmentation_not_computed"
      },
      calibration: raw.validation?.calibration || null
    }
  };
}

function buildMlAlphaTextSummary(report) {
  if (!report || !report.symbol) return `${BANNER}: ML alpha unavailable`;
  const pred = report.predicted_return_5d;
  const predStr = Number.isFinite(pred) ? `${(pred * 100).toFixed(2)}%` : "n/a";
  const testR2 = report.metrics?.test?.r2;
  const r2Str = Number.isFinite(testR2) ? testR2.toFixed(3) : "n/a";
  const quality = report.model_quality_score;
  const qStr = Number.isFinite(quality) ? quality.toFixed(3) : "n/a";
  const gate = report.quality_gate;
  const gateText = gate?.accepted
    ? "SHADOW ACCEPTED"
    : `MODEL UNUSABLE (${(gate?.validation_failures || gate?.missing_evidence || []).slice(0, 3).join(",") || "quality evidence missing"})`;
  const drivers = (report.primary_drivers || [])
    .slice(0, 3)
    .map((d) => d.feature)
    .join(", ");
  return (
    `${BANNER} | ${gateText} | ${report.symbol} @ ${report.as_of_date}: ` +
    `pred 5d return ${predStr} (test R²=${r2Str}, quality=${qStr}); ` +
    `drivers: ${drivers || "n/a"}`
  );
}

function compactMlAlphaOutput(full) {
  if (!full || !full.ok) return full;
  const r = full.prediction_report;
  const featureMatrixMeta = full.feature_matrix_meta || {};
  return {
    ok: true,
    banner: BANNER,
    simulation_only: true,
    symbol: full.symbol,
    date_range: full.date_range,
    data_source: full.data_source,
    price_semantics: full.price_semantics,
    data_quality: full.data_quality,
    n_rows: full.n_rows,
    feature_matrix_meta: {
      feature_schema_version: featureMatrixMeta.feature_schema_version || null,
      forward_horizon: featureMatrixMeta.forward_horizon ?? null,
      warmup_bars: featureMatrixMeta.warmup_bars ?? null,
      degraded: featureMatrixMeta.degraded === true,
      missing_features: featureMatrixMeta.missing_features || [],
      excluded_features_by_policy: featureMatrixMeta.excluded_features_by_policy || [],
      training_feature_names: featureMatrixMeta.training_feature_names || [],
      legacy_technical_features: featureMatrixMeta.legacy_technical_features || [],
      training_policy: featureMatrixMeta.training_policy || null
    },
    summary: buildMlAlphaTextSummary(r),
    predicted_return_5d: r.predicted_return_5d,
    model_quality_score: r.model_quality_score,
    confidence: r.confidence,
    confidence_is_quality_score: true,
    quality_gate: r.quality_gate,
    prediction_interval: r.prediction_interval,
    primary_drivers: r.primary_drivers,
    explainability: r.explainability_compact,
    metrics: r.metrics,
    direction_metrics: r.direction_metrics,
    benchmark: r.benchmark,
    leakage_check: r.leakage_check,
    walk_forward_summary: r.walk_forward_summary,
    ml_experiment: full.ml_experiment
      ? {
          schema_version: full.ml_experiment.schema_version,
          experiment_id: full.ml_experiment.experiment_id,
          run_id: full.ml_experiment.run_id,
          registry_status: full.ml_experiment.registry_status,
          dataset: full.ml_experiment.dataset,
          feature_schema: full.ml_experiment.feature_schema,
          label: full.ml_experiment.label,
          model: full.ml_experiment.model,
          metrics: {
            OOS: full.ml_experiment.metrics?.OOS
              ? {
                  r2: full.ml_experiment.metrics.OOS.r2 ?? null,
                  rmse: full.ml_experiment.metrics.OOS.rmse ?? null,
                  n: full.ml_experiment.metrics.OOS.n ?? null
                }
              : null
          },
          split_protocol: full.ml_experiment.split_protocol,
          warnings: full.ml_experiment.warnings,
          provenance: full.ml_experiment.provenance
        }
      : null,
    degraded: r.degraded
  };
}

async function runMlAlphaEngine(symbol, options = {}) {
  const cfg = resolveMlConfig(options.config || options);
  if (!cfg.enabled) {
    return { ok: false, banner: BANNER, simulation_only: true, error: "ml_alpha_disabled" };
  }

  const dr =
    options.dateRange && options.dateRange.startDate && options.dateRange.endDate
      ? options.dateRange
      : resolveAlphaResearchWindow(options.startDate, options.endDate);

  const useCase = String(options.use_case || config.ml_alpha?.data_source_use_case || "alpha_research");
  const resolved = resolveSymbolBarsForRange(symbol, dr.startDate, dr.endDate, { useCase, priceSemantics: options.priceSemantics || options.price_semantics });
  const bars = resolved.bars || [];
  if (!bars.length) {
    return {
      ok: false,
      banner: BANNER,
      simulation_only: true,
      symbol,
      error: "no_bars_loaded",
      data_source: resolved.source,
      price_semantics: resolved.price_semantics || null
    };
  }

  let headlines = options.headlines || [];
  const fetchSentimentOverlay = cfg.historical_training_use_sentiment !== true && options.skip_sentiment !== true;
  if (fetchSentimentOverlay && !headlines.length) {
    try {
      const sentiment = await getSentiment(symbol, {
        lookback_days: Number(config.alpha_research?.multimodal_alpha?.text_lookback_days || 5),
        from_scan: false,
        skip_deepseek: options.skip_deepseek === true
      });
      headlines = sentiment.headlines || [];
    } catch (_) {
      headlines = [];
    }
  }

  const matrix = await buildMlFeatureMatrixForSymbol(symbol, bars, {
    headlines: cfg.historical_training_use_sentiment ? headlines : [],
    skip_sentiment: !cfg.historical_training_use_sentiment,
    historical_training_use_fundamentals: cfg.historical_training_use_fundamentals,
    historical_training_use_sentiment: cfg.historical_training_use_sentiment,
    feature_schema_version: cfg.feature_schema_version,
    fundamentals: options.fundamentals
  });

  if (!matrix.usable || matrix.rows.length < cfg.min_samples) {
    return {
      ok: false,
      banner: BANNER,
      simulation_only: true,
      symbol,
      error: matrix.reason || "insufficient_samples",
      n_rows: matrix.n_rows,
      min_samples: cfg.min_samples,
      date_range: dr
    };
  }

  const split = chronologicalSplit(matrix.rows.length, {
    ...cfg,
    max_label_forward_horizon: cfg.forward_horizon,
    forward_horizon: cfg.forward_horizon,
    purge_rows: cfg.purge_rows
  });
  if (!split.usable) {
    return {
      ok: false,
      banner: BANNER,
      simulation_only: true,
      symbol,
      error: split.reason,
      n_rows: matrix.rows.length
    };
  }

  const overlays = await buildCurrentOverlays(symbol, bars, {
    headlines,
    skip_sentiment: options.skip_sentiment === true,
    fundamentals: options.fundamentals
  });

  const latestRowIndex = matrix.rows.length - 1;
  let modelPath = null;
  if (cfg.save_model) {
    const dir = path.join(__dirname, "..", "ml_models");
    modelPath = path.join(dir, `${symbol.replace(/\./g, "_")}.lgb`);
  }

  const trainingFeatureNames = matrix.training_feature_names || resolveTrainingFeatureNames(cfg);
  const lgbmPayload = {
    feature_names: trainingFeatureNames,
    rows: matrix.rows,
    splits: { train: split.train, validation: split.validation, test: split.test },
    lightgbm: cfg.lightgbm,
    use_optuna: cfg.use_optuna,
    optuna_trials: cfg.optuna_trials,
    save_model: cfg.save_model,
    model_path: modelPath,
    latest_index: latestRowIndex,
    explain: options.explain !== false,
    symbol
  };

  const startedAt = Date.now();
  const lgbm = runLightgbm(lgbmPayload);
  if (!lgbm.ok) {
    return {
      ok: false,
      banner: BANNER,
      simulation_only: true,
      symbol,
      error: lgbm.error,
      install_hint: lgbm.install_hint || (lgbm.error === "lightgbm_missing" ? "pip install lightgbm scikit-learn numpy" : undefined),
      n_rows: matrix.n_rows
    };
  }

  const mlTestPred = lgbm.metrics?.test?.predictions;
  if (mlTestPred && mlTestPred.y_true && mlTestPred.y_pred) {
    lgbm.metrics.test = {
      ...lgbm.metrics.test,
      ...regressionMetrics(mlTestPred.y_true, mlTestPred.y_pred),
      ...directionMetrics(mlTestPred.y_true, mlTestPred.y_pred)
    };
  }
  if (lgbm.metrics?.validation?.predictions) {
    const vp = lgbm.metrics.validation.predictions;
    lgbm.metrics.validation = {
      ...lgbm.metrics.validation,
      ...directionMetrics(vp.y_true || [], vp.y_pred || [])
    };
  }

  const benchmark = benchmarkMultiFactor(matrix, bars, split);
  const simpleBaselines = benchmarkSimpleBaselines(matrix, split);
  const mlTest = lgbm.metrics?.test || {};
  const benchmarkReport = buildBenchmarkReport(mlTest, benchmark, simpleBaselines);

  const walkForward = runWalkForward(matrix, bars, cfg);
  const leakageCheck = buildLeakageCheck(cfg, matrix, split);
  const prediction_report = buildPredictionReport({
    symbol,
    matrix,
    lgbm,
    split,
    benchmarkReport,
    walkForward,
    cfg,
    overlays,
    leakageCheck
  });
  const ml_experiment = buildMlExperimentArtifact({
    symbol,
    matrix,
    cfg,
    split,
    lgbm,
    walkForward,
    leakageCheck,
    benchmarkReport,
    prediction_report,
    resolved,
    dr,
    durationMs: Date.now() - startedAt
  });

  const trainR2 = lgbm.metrics?.train?.r2;
  const testR2 = lgbm.metrics?.test?.r2;
  let overfit_warning = null;
  if (trainR2 != null && testR2 != null && trainR2 - testR2 > 0.15) {
    overfit_warning = "train_r2_exceeds_test_r2";
  }

  return {
    ok: true,
    banner: BANNER,
    simulation_only: true,
    advisory_only: true,
    symbol,
    date_range: {
      start_date: dr.startDate,
      end_date: dr.endDate,
      calendar_today: dr.calendar_today
    },
    data_source: resolved.source,
    price_semantics: resolved.price_semantics || null,
    data_quality: resolved.quality,
    n_rows: matrix.n_rows,
    feature_matrix_meta: {
      feature_schema_version: matrix.feature_schema_version || null,
      forward_horizon: matrix.forward_horizon,
      warmup_bars: matrix.warmup_bars,
      degraded: matrix.degraded,
      missing_features: matrix.missing_features,
      excluded_features_by_policy: matrix.excluded_features_by_policy || [],
      training_feature_names: matrix.training_feature_names,
      legacy_technical_features: matrix.legacy_technical_features || [],
      training_policy: matrix.training_policy
    },
    metrics: lgbm.metrics,
    feature_importance: lgbm.feature_importance,
    predicted_return_5d: lgbm.latest_prediction?.predicted_return_5d ?? null,
    model_quality_score: prediction_report.model_quality_score,
    confidence: prediction_report.confidence,
    confidence_is_quality_score: true,
    quality_gate: prediction_report.quality_gate,
    prediction_report,
    explainability: prediction_report.explainability,
    ml_experiment,
    walk_forward: walkForward,
    leakage_check: leakageCheck,
    overfit_warning,
    optuna: lgbm.optuna || { used: false },
    top_features: getTopFeaturesFromImportance(lgbm.feature_importance, 10),
    model_path: lgbm.model_path || null,
    best_iteration: lgbm.best_iteration ?? null,
    summary: buildMlAlphaTextSummary(prediction_report)
  };
}

module.exports = {
  BANNER,
  resolveMlConfig,
  chronologicalSplit,
  splitTrainWithInnerValidation,
  runLightgbm,
  regressionMetrics,
  directionMetrics,
  fitLinearCalibration,
  benchmarkMultiFactor,
  benchmarkSimpleBaselines,
  buildMlQualityGate,
  buildLeakageCheck,
  aggregateFeatureImportance,
  getTopFeaturesFromImportance,
  runWalkForward,
  computeFoldImportanceStability,
  buildPrimaryDrivers,
  buildExplainabilityCompact,
  buildMlExperimentArtifact,
  normalizeExplainability,
  buildPredictionReport,
  buildMlAlphaTextSummary,
  compactMlAlphaOutput,
  runMlAlphaEngine
};
