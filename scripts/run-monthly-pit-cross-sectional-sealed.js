#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { readJson, writeJsonAtomic } = require("../atomic_json_store");
const { runtimePath } = require("../runtime_paths");
const { buildCrossSectionalDataset } = require("../research/cross_sectional_dataset");
const {
  evaluateCrossSectionalPredictions,
  evaluateExecutableRebalancePortfolio
} = require("../research/cross_sectional_validation");
const { runLightgbm } = require("../research/ml_alpha_engine");
const {
  createRegimeFeatureCache
} = require("../research/ml_feature_builder");
const monthly = require("./run-monthly-pit-cross-sectional-development");

const PROTOCOL_PATH = path.join(
  __dirname,
  "..",
  "research",
  "protocols",
  "monthly_pit_cross_sectional_sealed_v1.json"
);

function indicesForDates(rows, dates) {
  const allowed = new Set(dates);
  const indices = [];
  rows.forEach((row, index) => {
    if (allowed.has(row.date)) indices.push(index);
  });
  return indices;
}

function buildFrozenSplit(rows, protocol) {
  const dates = [...new Set(rows.map((row) => row.date))].sort();
  const developmentDates = dates.filter(
    (date) => date <= protocol.dates.development_signal_end
  );
  const sealedDates = dates.filter(
    (date) =>
      date >= protocol.dates.sealed_signal_start &&
      date <= protocol.dates.sealed_signal_end
  );
  const validationCount = Number(protocol.fit_policy.validation_dates);
  const purge = Math.max(
    Number(protocol.fit_policy.purge_dates),
    Number(protocol.fit_policy.forward_horizon_dates)
  );
  const validationStart = developmentDates.length - validationCount;
  const trainEnd = validationStart - purge;
  if (trainEnd < 120 || validationStart < 0 || sealedDates.length < 1) {
    throw new Error("Frozen split has insufficient train, validation, or sealed dates");
  }
  const trainDates = developmentDates.slice(0, trainEnd);
  const validationDates = developmentDates.slice(validationStart);
  return {
    train_dates: trainDates,
    validation_dates: validationDates,
    sealed_dates: sealedDates,
    train: indicesForDates(rows, trainDates),
    validation: indicesForDates(rows, validationDates),
    test: indicesForDates(rows, sealedDates),
    purge_dates: purge
  };
}

function applyPrimaryGate(statistical, executable, protocol) {
  const threshold = protocol.primary_promotion_gate;
  const checks = {
    enough_sealed_dates:
      Number(statistical.date_count) >= Number(threshold.minimum_sealed_dates),
    mean_daily_rank_ic:
      Number(statistical.mean_daily_rank_ic) >=
      Number(threshold.minimum_mean_daily_rank_ic),
    median_daily_rank_ic:
      Number(statistical.median_daily_rank_ic) >=
      Number(threshold.minimum_median_daily_rank_ic),
    positive_rank_ic_ratio:
      Number(statistical.positive_rank_ic_ratio) >=
      Number(threshold.minimum_positive_rank_ic_ratio),
    enough_executable_periods:
      Number(executable.period_count) >= Number(threshold.minimum_executable_periods),
    executable_cumulative_excess:
      Number(executable.cumulative_excess_return) >
      Number(threshold.minimum_executable_cumulative_excess),
    executable_max_drawdown:
      Number(executable.max_drawdown) >=
      Number(threshold.minimum_executable_max_drawdown)
  };
  return {
    passed: Object.values(checks).every(Boolean),
    thresholds: threshold,
    checks
  };
}

function evaluateCandidate({
  candidate,
  role,
  schema,
  features,
  fetched,
  universe,
  pointInTimeMeta,
  rawBarsBySymbol,
  protocol,
  sharedFeatureState
}) {
  const memberUnion = new Set(
    universe.snapshots.flatMap((snapshot) =>
      snapshot.members.map((member) => member.symbol)
    )
  );
  const matrices = monthly.buildMatrices(
    fetched,
    schema,
    memberUnion,
    sharedFeatureState
  );
  const dataset = buildCrossSectionalDataset(matrices, {
    minimum_cross_section: 40,
    feature_names: features,
    start_date: universe.first_effective_from,
    end_date: protocol.dates.data_end_for_forward_labels,
    universe_snapshots: universe.snapshots,
    industry_resolver: (symbol, date) =>
      pointInTimeMeta.resolve(symbol, date).historical_industry.l1_name,
    industry_neutral: true
  });
  const split = buildFrozenSplit(dataset.rows, protocol);
  const output = runLightgbm({
    feature_names: dataset.feature_names,
    label_name: dataset.label_name,
    rows: dataset.rows,
    splits: {
      train: split.train,
      validation: split.validation,
      test: split.test
    },
    lightgbm: protocol.model,
    use_optuna: false,
    save_model: false,
    timeout_ms: 300000
  });
  if (!output.ok) throw new Error(`${candidate} failed: ${output.error}`);
  const predictions = output.metrics?.test?.predictions?.y_pred || [];
  const statistical = evaluateCrossSectionalPredictions(
    dataset.rows,
    split.test,
    predictions,
    { top_fraction: 0.1, one_way_cost_bps: 15 }
  );
  const executable = evaluateExecutableRebalancePortfolio(
    dataset.rows,
    split.test,
    predictions,
    rawBarsBySymbol,
    {
      rebalance_every_dates: protocol.execution.rebalance_every_dates,
      top_n: protocol.execution.top_n,
      initial_capital: protocol.execution.initial_capital_cny
    }
  );
  return {
    candidate,
    role,
    feature_schema: schema,
    feature_names: features,
    dataset: {
      row_count: dataset.row_count,
      date_count: dataset.date_count,
      hash: monthly.sha256(dataset.rows),
      sealed_row_count: split.test.length,
      sealed_date_count: split.sealed_dates.length
    },
    split: {
      train_start: split.train_dates[0],
      train_end: split.train_dates.at(-1),
      validation_start: split.validation_dates[0],
      validation_end: split.validation_dates.at(-1),
      purge_dates: split.purge_dates,
      sealed_start: split.sealed_dates[0],
      sealed_end: split.sealed_dates.at(-1)
    },
    best_iteration: output.best_iteration,
    statistical,
    executable,
    feature_importance: (output.feature_importance || []).slice(0, 12)
  };
}

async function main() {
  const protocol = JSON.parse(fs.readFileSync(PROTOCOL_PATH, "utf8"));
  const protocolHash = monthly.sha256(protocol);
  const statePath = runtimePath(
    "sealed",
    `${protocol.protocol_id}.state.json`
  );
  const reportPath = runtimePath(
    "reports",
    `${protocol.protocol_id}.result.json`
  );
  const existingReport = readJson(reportPath, null);
  if (existingReport) {
    throw new Error(
      `Sealed result already exists and cannot be rerun: ${reportPath}`
    );
  }
  const existingState = readJson(statePath, null);
  if (existingState && existingState.protocol_hash !== protocolHash) {
    throw new Error("Sealed protocol hash changed after arming");
  }
  writeJsonAtomic(statePath, {
    schema: "sealed_research_state.v1",
    protocol_id: protocol.protocol_id,
    protocol_hash: protocolHash,
    status: "armed",
    armed_at: existingState?.armed_at || new Date().toISOString(),
    operational_resume_count:
      Number(existingState?.operational_resume_count || 0) +
      (existingState ? 1 : 0),
    analytical_result_reviewed: false
  });

  monthly.applySettings({
    data_start: protocol.dates.data_start,
    development_end: protocol.dates.data_end_for_forward_labels,
    sealed_outer_start: protocol.dates.sealed_signal_start,
    target_size: protocol.universe.target_size,
    universe_entry_rank: protocol.universe.entry_rank,
    universe_exit_rank: protocol.universe.exit_rank,
    minimum_residence_months: protocol.universe.minimum_residence_months,
    trailing_liquidity_days: protocol.universe.trailing_liquidity_days,
    minimum_average_turnover_cny:
      protocol.universe.minimum_average_turnover_cny,
    rebalance_every_dates: protocol.execution.rebalance_every_dates,
    top_n: protocol.execution.top_n,
    initial_capital: protocol.execution.initial_capital_cny,
    cache_namespace: "monthly_pit_bars_sealed_v1"
  });

  writeJsonAtomic(statePath, {
    ...readJson(statePath, {}),
    status: "sealed_data_access_started",
    sealed_data_access_started_at: new Date().toISOString()
  });

  const stocks = monthly.fetchStockHistory();
  const pointInTimeMeta = monthly.fetchPointInTimeMeta();
  const calendar = monthly.fetchRebalanceCalendar();
  const liquiditySnapshots = await monthly.fetchTrailingLiquiditySnapshots(
    calendar.snapshots,
    calendar.dates
  );
  const universe = monthly.constructMonthlyUniverse(
    liquiditySnapshots,
    stocks,
    pointInTimeMeta
  );
  const fetched = await monthly.fetchUnionBars(universe, stocks);
  const universeSummary = monthly.summarizeUniverse(universe);
  const rawBarsBySymbol = Object.fromEntries(
    fetched.filter((item) => item.ok).map((item) => [item.symbol, item.raw])
  );
  const sharedFeatureState = {
    regime_feature_cache: createRegimeFeatureCache()
  };

  const primary = evaluateCandidate({
    candidate: protocol.primary_candidate,
    role: "primary",
    schema: "ml_features.v1",
    features: protocol.features[protocol.primary_candidate],
    fetched,
    universe,
    pointInTimeMeta,
    rawBarsBySymbol,
    protocol,
    sharedFeatureState
  });
  primary.promotion_gate = applyPrimaryGate(
    primary.statistical,
    primary.executable,
    protocol
  );

  const shadows = protocol.shadow_candidates.map((candidate) =>
    evaluateCandidate({
      candidate,
      role: "shadow_not_eligible_for_this_round",
      schema: "ml_features.v2",
      features: protocol.features[candidate],
      fetched,
      universe,
      pointInTimeMeta,
      rawBarsBySymbol,
      protocol,
      sharedFeatureState
    })
  );

  const report = {
    schema: "monthly_pit_cross_sectional_sealed_result.v1",
    generated_at: new Date().toISOString(),
    banner: protocol.banner,
    simulation_only: true,
    protocol_id: protocol.protocol_id,
    protocol_hash: protocolHash,
    protocol_path: PROTOCOL_PATH,
    sealed_outer_holdout: {
      touched_once: true,
      candidate_roles_frozen: true,
      registry_transition_automatic: false
    },
    universe_summary: universeSummary,
    universe_hash: monthly.sha256(universe.snapshots),
    fetched_union_count: fetched.length,
    usable_union_count: fetched.filter((item) => item.ok).length,
    primary,
    shadows,
    decision: primary.promotion_gate.passed
      ? "primary_eligible_for_human_review"
      : "primary_failed_keep_experimental",
    interpretation_guard:
      "Only v1_validated is eligible in this review. v2_lean is shadow evidence and cannot replace the primary based on this sealed result."
  };
  writeJsonAtomic(reportPath, report);
  writeJsonAtomic(statePath, {
    ...readJson(statePath, {}),
    status: "completed_unreviewed",
    completed_at: new Date().toISOString(),
    report_path: reportPath,
    report_hash: monthly.sha256(report),
    analytical_result_reviewed: false
  });
  process.stdout.write(
    `${JSON.stringify({
      report_path: reportPath,
      protocol_hash: protocolHash,
      decision: report.decision,
      universe_summary: universeSummary,
      primary: {
        candidate: primary.candidate,
        split: primary.split,
        promotion_gate: primary.promotion_gate,
        statistical: {
          date_count: primary.statistical.date_count,
          mean_daily_rank_ic: primary.statistical.mean_daily_rank_ic,
          median_daily_rank_ic: primary.statistical.median_daily_rank_ic,
          positive_rank_ic_ratio: primary.statistical.positive_rank_ic_ratio
        },
        executable: {
          period_count: primary.executable.period_count,
          cumulative_return: primary.executable.cumulative_return,
          cumulative_excess_return:
            primary.executable.cumulative_excess_return,
          max_drawdown: primary.executable.max_drawdown
        }
      },
      shadows: shadows.map((shadow) => ({
        candidate: shadow.candidate,
        role: shadow.role,
        mean_daily_rank_ic: shadow.statistical.mean_daily_rank_ic,
        cumulative_excess_return:
          shadow.executable.cumulative_excess_return
      }))
    }, null, 2)}\n`
  );
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  PROTOCOL_PATH,
  buildFrozenSplit,
  applyPrimaryGate
};
