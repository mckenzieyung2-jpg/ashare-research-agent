#!/usr/bin/env node
"use strict";

const { performance } = require("perf_hooks");
const {
  resetBridgeRuntime,
  getBridgeRuntimeSnapshot
} = require("../research/bridge");
const { runCrossSectionalModelCompetition } = require("../research/cross_sectional_model_competition");

function buildSyntheticDataset() {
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

function buildSyntheticFolds(dataset) {
  return [{
    fold: 1,
    train: Array.from({ length: 40 }, (_, index) => index),
    validation: Array.from({ length: 10 }, (_, index) => index + 40),
    test: Array.from({ length: 10 }, (_, index) => index + 50),
    test_dates: [...new Set(dataset.rows.slice(50, 60).map((row) => row.date))],
    purge_dates: []
  }];
}

function summarizeCompetition(competition) {
  const metrics = {};
  for (const [name, entry] of Object.entries(competition.models)) {
    metrics[name] = {
      mean_daily_rank_ic: entry.summary?.mean_daily_rank_ic ?? null,
      mean_top_excess_after_cost: entry.summary?.mean_top_excess_after_cost ?? null,
      valid_fold_count: entry.summary?.valid_fold_count ?? 0
    };
  }
  return metrics;
}

function benchmarkMode(singlePythonWorker) {
  resetBridgeRuntime({ concurrency: 1 });
  const dataset = buildSyntheticDataset();
  const folds = buildSyntheticFolds(dataset);
  const wallStart = performance.now();
  const cpuStart = process.cpuUsage();
  const competition = runCrossSectionalModelCompetition(dataset, folds, {}, {
    single_python_worker: singlePythonWorker,
    timeout_ms: 180000,
    lightgbm: { n_estimators: 20, early_stopping_rounds: 5 }
  });
  const wallMs = performance.now() - wallStart;
  const cpuEnd = process.cpuUsage(cpuStart);
  const cpuMs = (cpuEnd.user + cpuEnd.system) / 1000;
  const runtime = getBridgeRuntimeSnapshot();
  return {
    single_python_worker: singlePythonWorker,
    wall_time_ms: wallMs,
    cpu_time_ms: cpuMs,
    peak_rss_bytes: runtime.observatory.peak_rss_bytes,
    subprocess_spawns: runtime.observatory.subprocess_spawns,
    cache_hit_rate: runtime.observatory.cache_hit_rate,
    model_metrics: summarizeCompetition(competition),
    winner: competition.selection?.winner || null
  };
}

function main() {
  const legacy = benchmarkMode(false);
  const optimized = benchmarkMode(true);
  const report = {
    schema: "bridge_runtime_benchmark.v1",
    generated_at: new Date().toISOString(),
    sealed_outer_holdout_accessed: false,
    legacy,
    optimized,
    deltas: {
      wall_time_ms: optimized.wall_time_ms - legacy.wall_time_ms,
      cpu_time_ms: optimized.cpu_time_ms - legacy.cpu_time_ms,
      subprocess_spawns: optimized.subprocess_spawns - legacy.subprocess_spawns
    }
  };
  console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) {
  main();
}

module.exports = { benchmarkMode, buildSyntheticDataset };
