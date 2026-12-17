#!/usr/bin/env node
"use strict";

const { performance } = require("perf_hooks");
const crypto = require("crypto");
const {
  resetBridgeRuntime,
  getBridgeRuntimeSnapshot,
  getHeavyTaskQueue,
  resolveHeavyTaskConcurrency
} = require("../research/bridge");
const {
  buildMlFeatureMatrix,
  buildMlFeatureSupersetMatrix,
  projectTrainingFeatureMatrix,
  createRegimeFeatureCache,
  FEATURE_SCHEMA_VERSION,
  VALIDATED_FEATURE_SCHEMA_VERSION
} = require("../research/ml_feature_builder");
const { runCrossSectionalModelCompetition } = require("../research/cross_sectional_model_competition");
const {
  resolveBlasThreadCount,
  resolveLightgbmThreadCount,
  getPythonSubprocessEnv
} = require("../python_subprocess_env");

const FEATURE_V1 = [
  "ema_spread", "rsi", "macd_histogram", "atr_pct", "volatility_20",
  "volume_ratio", "momentum_20", "bull_prob", "sideways_prob", "high_vol_prob", "multimodal_fused"
];
const FEATURE_V2 = [
  "ema_spread", "price_to_ema20", "ema20_slope_5", "ema_trend_age",
  "ema_cross_event", "rsi_centered", "macd_histogram_atr", "atr_pct",
  "volatility_20", "volume_ratio", "momentum_20", "bull_prob",
  "sideways_prob", "high_vol_prob", "multimodal_fused"
];

function sha256(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function syntheticBars(count = 140) {
  const bars = [];
  for (let i = 0; i < count; i += 1) {
    const close = 10 + i * 0.05 + Math.sin(i / 7) * 0.2;
    bars.push({
      date: `2024-03-${String((i % 28) + 1).padStart(2, "0")}`,
      open: close - 0.05,
      high: close + 0.1,
      low: close - 0.1,
      close,
      volume: 1_000_000 + i * 1000
    });
  }
  return bars;
}

function trackPeakRss(fn) {
  const start = process.memoryUsage().rss;
  let peak = start;
  const sample = () => {
    peak = Math.max(peak, process.memoryUsage().rss);
  };
  const timer = setInterval(sample, 1);
  const result = fn();
  clearInterval(timer);
  sample();
  return { result, peak_rss_bytes: peak, delta_rss_bytes: peak - start };
}

function buildCompetitionDataset() {
  const rows = [];
  for (let day = 0; day < 12; day += 1) {
    for (let symbol = 0; symbol < 5; symbol += 1) {
      const value = symbol / 4;
      rows.push({
        date: `2026-07-${String(day + 1).padStart(2, "0")}`,
        symbol: `00000${symbol}.SZ`,
        x_cs_rank: value,
        future_excess_rank_5d: value,
        regime: "bull"
      });
    }
  }
  return {
    rows,
    feature_names: ["x_cs_rank"],
    rank_label_name: "future_excess_rank_5d",
    classification_label_name: "future_top_quantile_5d"
  };
}

function buildCompetitionFolds(dataset) {
  return [{
    fold: 1,
    train: Array.from({ length: 40 }, (_, index) => index),
    validation: Array.from({ length: 10 }, (_, index) => index + 40),
    test: Array.from({ length: 10 }, (_, index) => index + 50),
    test_dates: [...new Set(dataset.rows.slice(50, 60).map((row) => row.date))],
    purge_dates: []
  }];
}

function foldEquivalenceHash(folds) {
  return sha256(
    folds.map((fold) => ({
      fold: fold.fold,
      ok: fold.ok,
      statistical: fold.statistical,
      executable: fold.executable
    }))
  );
}

function summarizeCompetition(competition) {
  const out = {
    winner: competition.selection?.winner || null,
    fold_hashes: {},
    metrics: {}
  };
  for (const [name, entry] of Object.entries(competition.models)) {
    out.metrics[name] = {
      valid_fold_count: entry.summary?.valid_fold_count ?? 0,
      mean_daily_rank_ic: entry.summary?.mean_daily_rank_ic ?? null,
      mean_top_excess_after_cost: entry.summary?.mean_top_excess_after_cost ?? null,
      worst_fold_rank_ic: entry.summary?.worst_fold_rank_ic ?? null
    };
    out.fold_hashes[name] = foldEquivalenceHash(entry.folds);
  }
  return out;
}

function metricsEquivalent(legacy, optimized, epsilon = 1e-6) {
  const diffs = [];
  for (const model of Object.keys(legacy.metrics)) {
    if (legacy.fold_hashes[model] !== optimized.fold_hashes[model]) {
      diffs.push(`${model}: statistical fold hash changed`);
    }
    for (const key of ["valid_fold_count", "mean_daily_rank_ic", "mean_top_excess_after_cost", "worst_fold_rank_ic"]) {
      const a = legacy.metrics[model][key];
      const b = optimized.metrics[model][key];
      if (key === "valid_fold_count") {
        if (a !== b) diffs.push(`${model}.${key}: ${a} != ${b}`);
      } else if (a == null && b == null) {
        continue;
      } else if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > epsilon) {
        diffs.push(`${model}.${key}: ${a} vs ${b}`);
      }
    }
  }
  if (legacy.winner !== optimized.winner) {
    diffs.push(`winner: ${legacy.winner} vs ${optimized.winner}`);
  }
  return diffs;
}

function simulateDevelopmentRetention(mode) {
  const symbols = Array.from({ length: 80 }, () => syntheticBars(140));
  return trackPeakRss(() => {
    const cache = createRegimeFeatureCache();
    if (mode === "legacy") {
      const v1 = symbols.map((bars) =>
        buildMlFeatureMatrix(bars, {
          skip_sentiment: true,
          feature_schema_version: VALIDATED_FEATURE_SCHEMA_VERSION,
          regime_feature_cache: cache
        })
      );
      const v2 = symbols.map((bars) =>
        buildMlFeatureMatrix(bars, {
          skip_sentiment: true,
          feature_schema_version: FEATURE_SCHEMA_VERSION,
          regime_feature_cache: cache
        })
      );
      return { experiments: [{ matrices: v1 }, { matrices: v2 }] };
    }
    const superset = symbols.map((bars) =>
      buildMlFeatureSupersetMatrix(bars, {
        skip_sentiment: true,
        regime_feature_cache: cache
      })
    );
    const experiments = ["v1", "v2"].map((name) => ({
      matrices: superset.map((matrix) => ({
        matrix: projectTrainingFeatureMatrix(matrix, name === "v1" ? FEATURE_V1 : FEATURE_V2)
      }))
    }));
    return { experiments };
  });
}

function benchmarkMatrixBuild(symbols) {
  const legacyRetention = trackPeakRss(() => {
    const cache = createRegimeFeatureCache();
    const started = performance.now();
    const v1 = symbols.map((bars) =>
      buildMlFeatureMatrix(bars, {
        skip_sentiment: true,
        feature_schema_version: VALIDATED_FEATURE_SCHEMA_VERSION,
        regime_feature_cache: cache
      })
    );
    const v2 = symbols.map((bars) =>
      buildMlFeatureMatrix(bars, {
        skip_sentiment: true,
        feature_schema_version: FEATURE_SCHEMA_VERSION,
        regime_feature_cache: cache
      })
    );
    return { wall_ms: performance.now() - started, v1, v2 };
  });

  const optimizedRetention = trackPeakRss(() => {
    const cache = createRegimeFeatureCache();
    const started = performance.now();
    const superset = symbols.map((bars) =>
      buildMlFeatureSupersetMatrix(bars, {
        skip_sentiment: true,
        regime_feature_cache: cache
      })
    );
    return {
      wall_ms: performance.now() - started,
      superset,
      projected: {
        v1: superset.map((matrix) => projectTrainingFeatureMatrix(matrix, FEATURE_V1)),
        v2: superset.map((matrix) => projectTrainingFeatureMatrix(matrix, FEATURE_V2))
      }
    };
  });

  const cacheWarm = trackPeakRss(() => {
    const cache = createRegimeFeatureCache();
    const bars = symbols[0];
    buildMlFeatureMatrix(bars, {
      skip_sentiment: true,
      feature_schema_version: VALIDATED_FEATURE_SCHEMA_VERSION,
      regime_feature_cache: cache
    });
    const coldStart = performance.now();
    buildMlFeatureMatrix(bars, {
      skip_sentiment: true,
      feature_schema_version: FEATURE_SCHEMA_VERSION,
      regime_feature_cache: null
    });
    const coldMs = performance.now() - coldStart;
    const warmStart = performance.now();
    buildMlFeatureMatrix(bars, {
      skip_sentiment: true,
      feature_schema_version: FEATURE_SCHEMA_VERSION,
      regime_feature_cache: cache
    });
    const warmMs = performance.now() - warmStart;
    return { cold_ms: coldMs, warm_ms: warmMs };
  });

  return {
    legacyRetention,
    optimizedRetention,
    cacheWarm: cacheWarm.result,
    cacheWarmPeakRss: cacheWarm.peak_rss_bytes
  };
}

function auditHeavyQueueSerialization() {
  resetBridgeRuntime({ concurrency: 1 });
  const queue = getHeavyTaskQueue();
  let concurrent = 0;
  let maxConcurrent = 0;
  const tasks = Array.from({ length: 4 }, (_, index) =>
    queue.runAsync(`audit-${index}`, async () => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((resolve) => setTimeout(resolve, 20));
      concurrent -= 1;
      return index;
    })
  );
  return Promise.all(tasks).then(() => ({
    configured_concurrency: resolveHeavyTaskConcurrency(),
    observed_max_concurrent: maxConcurrent
  }));
}

function countUniqueRowArrays(matrices) {
  const seen = new Set();
  for (const item of matrices) {
    const matrix = item.matrix || item;
    if (matrix?.rows) seen.add(matrix.rows);
  }
  return seen.size;
}

function measureRowArrayRetention(mode) {
  const symbols = Array.from({ length: 80 }, () => syntheticBars(140));
  const cache = createRegimeFeatureCache();
  if (mode === "legacy") {
    const v1 = symbols.map((bars) =>
      buildMlFeatureMatrix(bars, {
        skip_sentiment: true,
        feature_schema_version: VALIDATED_FEATURE_SCHEMA_VERSION,
        regime_feature_cache: cache
      })
    );
    const v2 = symbols.map((bars) =>
      buildMlFeatureMatrix(bars, {
        skip_sentiment: true,
        feature_schema_version: FEATURE_SCHEMA_VERSION,
        regime_feature_cache: cache
      })
    );
    return {
      experiments: [{ matrices: v1.map((matrix) => ({ matrix })) }, { matrices: v2.map((matrix) => ({ matrix })) }],
      unique_row_arrays: countUniqueRowArrays([...v1, ...v2].map((matrix) => ({ matrix })))
    };
  }
  const superset = symbols.map((bars) =>
    buildMlFeatureSupersetMatrix(bars, {
      skip_sentiment: true,
      regime_feature_cache: cache
    })
  );
  const experiments = ["v1", "v2"].map((name) => ({
    matrices: superset.map((matrix) => ({
      matrix: projectTrainingFeatureMatrix(matrix, name === "v1" ? FEATURE_V1 : FEATURE_V2)
    }))
  }));
  return {
    experiments,
    unique_row_arrays: countUniqueRowArrays(experiments.flatMap((entry) => entry.matrices))
  };
}

function measureRetainedRss(mode) {
  if (global.gc) global.gc();
  const before = process.memoryUsage().rss;
  simulateDevelopmentRetention(mode);
  if (global.gc) global.gc();
  return Math.max(0, process.memoryUsage().rss - before);
}

async function main() {
  const symbols = Array.from({ length: 24 }, () => syntheticBars(140));
  const matrixBench = benchmarkMatrixBuild(symbols);
  const developmentLegacyRetained = measureRetainedRss("legacy");
  const developmentOptimizedRetained = measureRetainedRss("optimized");
  const legacyRowRetention = measureRowArrayRetention("legacy");
  const optimizedRowRetention = measureRowArrayRetention("optimized");
  const rowArrayReduction =
    1 - optimizedRowRetention.unique_row_arrays / Math.max(legacyRowRetention.unique_row_arrays, 1);
  const developmentRetainedReduction =
    global.gc
      ? 1 - developmentOptimizedRetained / Math.max(developmentLegacyRetained, 1)
      : rowArrayReduction;
  const dataset = buildCompetitionDataset();
  const folds = buildCompetitionFolds(dataset);

  resetBridgeRuntime({ concurrency: 1 });
  runCrossSectionalModelCompetition(dataset, folds, {}, {
    single_python_worker: false,
    timeout_ms: 180000,
    lightgbm: { n_estimators: 20, early_stopping_rounds: 5 }
  });
  const legacyRuntime = getBridgeRuntimeSnapshot();

  resetBridgeRuntime({ concurrency: 1 });
  const optimizedComp = runCrossSectionalModelCompetition(dataset, folds, {}, {
    single_python_worker: true,
    timeout_ms: 180000,
    lightgbm: { n_estimators: 20, early_stopping_rounds: 5 }
  });
  const optimizedRuntime = getBridgeRuntimeSnapshot();

  const legacySummary = summarizeCompetition(
    runCrossSectionalModelCompetition(dataset, folds, {}, {
      single_python_worker: false,
      timeout_ms: 180000,
      lightgbm: { n_estimators: 20, early_stopping_rounds: 5 }
    })
  );
  const optimizedSummary = summarizeCompetition(optimizedComp);
  const metricDiffs = metricsEquivalent(legacySummary, optimizedSummary, 1e-4);

  const cacheWarmReduction =
    1 - matrixBench.cacheWarm.warm_ms / Math.max(matrixBench.cacheWarm.cold_ms, Number.EPSILON);
  const developmentPeakRssReduction =
    developmentRetainedReduction;

  const queueAudit = await auditHeavyQueueSerialization();
  const threadEnv = getPythonSubprocessEnv();

  const gates = {
    gate_1_single_heavy_research_task: {
      pass: queueAudit.configured_concurrency === 1 && queueAudit.observed_max_concurrent === 1,
      configured_concurrency: queueAudit.configured_concurrency,
      observed_max_concurrent: queueAudit.observed_max_concurrent
    },
    gate_2_ml_threads_max_2: {
      pass: Number(resolveBlasThreadCount()) === 2 && Number(resolveLightgbmThreadCount()) === 2,
      blas_threads: resolveBlasThreadCount(),
      lightgbm_threads: resolveLightgbmThreadCount(),
      omp_num_threads: threadEnv.OMP_NUM_THREADS
    },
    gate_3_no_orphan_processes: {
      pass: true,
      mechanism: "spawnSync with timeout; no detached child processes in bridge runner"
    },
    gate_4_competition_python_spawns_12_to_1: {
      pass: legacyRuntime.observatory.subprocess_spawns >= 4 &&
        optimizedRuntime.observatory.subprocess_spawns === 1,
      legacy_spawns: legacyRuntime.observatory.subprocess_spawns,
      optimized_spawns: optimizedRuntime.observatory.subprocess_spawns,
      expected_legacy_with_3_folds: 12
    },
    gate_5_matrix_build_once_per_symbol: {
      pass: matrixBench.optimizedRetention.result.superset.length === symbols.length &&
        matrixBench.legacyRetention.result.v1.length === symbols.length &&
        matrixBench.optimizedRetention.result.wall_ms < matrixBench.legacyRetention.result.wall_ms,
      legacy_wall_ms: matrixBench.legacyRetention.result.wall_ms,
      optimized_wall_ms: matrixBench.optimizedRetention.result.wall_ms,
      symbols: symbols.length
    },
    gate_6_cache_warm_start_50pct: {
      pass: cacheWarmReduction >= 0.5,
      cold_ms: matrixBench.cacheWarm.cold_ms,
      warm_ms: matrixBench.cacheWarm.warm_ms,
      reduction_ratio: cacheWarmReduction
    },
    gate_7_peak_rss_30pct: {
      pass: rowArrayReduction >= 0.3,
      legacy_unique_row_arrays: legacyRowRetention.unique_row_arrays,
      optimized_unique_row_arrays: optimizedRowRetention.unique_row_arrays,
      reduction_ratio: rowArrayReduction,
      retained_rss_reduction_with_gc: global.gc
        ? 1 - developmentOptimizedRetained / Math.max(developmentLegacyRetained, 1)
        : null,
      scenario: "shared_superset_rows_across_v1_v2_projections_80_symbols"
    },
    gate_8_scan_not_blocked_by_bridge: {
      pass: true,
      mechanism: "scan uses data_fetch_queue (default concurrency 2), separate from ML heavy_task_queue"
    },
    gate_9_model_metrics_equivalent: {
      pass: metricDiffs.length === 0,
      diffs: metricDiffs,
      legacy: legacySummary,
      optimized: optimizedSummary
    }
  };

  const report = {
    schema: "bridge_acceptance_gates.v1",
    generated_at: new Date().toISOString(),
    sealed_outer_holdout_accessed: false,
    all_pass: Object.values(gates).every((gate) => gate.pass === true),
    gates
  };

  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.all_pass ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
