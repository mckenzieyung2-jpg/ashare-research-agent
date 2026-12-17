#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const config = require("../config.json");
const tushare = require("../tushare_provider");
const { evaluateBarQuality } = require("../data_provider");
const { writeJsonAtomic } = require("../atomic_json_store");
const { runtimePath } = require("../runtime_paths");
const { buildMlFeatureMatrix } = require("../research/ml_feature_builder");
const { buildCoreResearchPoolSnapshot } = require("../research/research_universe");
const { buildCrossSectionalDataset } = require("../research/cross_sectional_dataset");
const {
  mean,
  median,
  buildPurgedDateFolds,
  evaluateCrossSectionalPredictions
} = require("../research/cross_sectional_validation");
const { runLightgbm } = require("../research/ml_alpha_engine");

const SETTINGS = {
  anchor_date: "2023-12-29",
  data_start: "2023-01-01",
  development_end: "2026-04-10",
  sealed_outer_start: "2026-04-20",
  target_size: 80,
  prefetch_size: 100,
  minimum_cross_section: 40,
  fetch_concurrency: 4,
  one_way_cost_bps: 15
};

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
  ]
};

function compactDate(value) {
  return String(value || "").replace(/-/g, "");
}

function isoDate(value) {
  const raw = String(value || "");
  return /^\d{8}$/.test(raw)
    ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
    : raw.slice(0, 10);
}

function dayDiff(start, end) {
  return Math.floor(
    (new Date(`${end}T12:00:00Z`) - new Date(`${start}T12:00:00Z`)) / 86_400_000
  );
}

function sha256(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function isMainBoard(symbol) {
  return /^(?:600|601|603|605)\d{3}\.SH$/.test(symbol) ||
    /^(?:000|001|002)\d{3}\.SZ$/.test(symbol);
}

function fetchStockHistoryAtAnchor() {
  const rows = [];
  for (const status of ["L", "D", "P"]) {
    const result = tushare.requestSync(
      "stock_basic",
      { exchange: "", list_status: status },
      "ts_code,symbol,name,area,industry,market,list_date,delist_date,list_status",
      { timeoutMs: 30000 }
    );
    if (!result.ok) throw new Error(`stock_basic ${status} failed: ${result.error}`);
    rows.push(...result.rows);
  }
  const anchor = compactDate(SETTINGS.anchor_date);
  return rows.filter((row) => {
    const listDate = String(row.list_date || "");
    const delistDate = String(row.delist_date || "");
    return (
      isMainBoard(row.ts_code) &&
      listDate &&
      listDate <= anchor &&
      (!delistDate || delistDate > anchor) &&
      !/(?:^|\*)ST|退/i.test(String(row.name || ""))
    );
  });
}

function fetchAnchorLiquidity() {
  const daily = tushare.requestSync(
    "daily",
    { trade_date: compactDate(SETTINGS.anchor_date) },
    "ts_code,trade_date,close,vol,amount",
    { timeoutMs: 30000 }
  );
  if (!daily.ok) throw new Error(`anchor daily failed: ${daily.error}`);
  const basics = tushare.requestSync(
    "daily_basic",
    { trade_date: compactDate(SETTINGS.anchor_date) },
    "ts_code,trade_date,turnover_rate,total_mv,circ_mv",
    { timeoutMs: 30000 }
  );
  if (!basics.ok) throw new Error(`anchor daily_basic failed: ${basics.error}`);
  return {
    daily: new Map(daily.rows.map((row) => [row.ts_code, row])),
    basics: new Map(basics.rows.map((row) => [row.ts_code, row]))
  };
}

function buildAnchorCandidates() {
  const stocks = fetchStockHistoryAtAnchor();
  const liquidity = fetchAnchorLiquidity();
  return stocks
    .map((stock) => {
      const daily = liquidity.daily.get(stock.ts_code);
      const basic = liquidity.basics.get(stock.ts_code);
      const amountCny = Number(daily?.amount) * 1000;
      return {
        symbol: stock.ts_code,
        name: stock.name || null,
        industry: stock.industry || null,
        listed_days: dayDiff(isoDate(stock.list_date), SETTINGS.anchor_date),
        average_turnover_cny: amountCny,
        anchor_turnover_rate: Number(basic?.turnover_rate),
        anchor_circ_mv_cny: Number(basic?.circ_mv) * 10_000,
        data_quality_score: 100,
        trade_status: daily ? "1" : "0"
      };
    })
    .filter((row) => Number.isFinite(row.average_turnover_cny))
    .sort((a, b) => b.average_turnover_cny - a.average_turnover_cny)
    .slice(0, SETTINGS.prefetch_size);
}

async function mapConcurrent(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function runWorker() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runWorker));
  return results;
}

async function fetchCoreBars(members) {
  return mapConcurrent(members, SETTINGS.fetch_concurrency, async (member, index) => {
    const result = await tushare.fetchDailyRangeAsync(
      member.symbol,
      compactDate(SETTINGS.data_start),
      compactDate(SETTINGS.development_end),
      { priceSemantics: "adjusted", timeoutMs: 30000 }
    );
    if (!result.ok) {
      console.log(`[${index + 1}/${members.length}] ${member.symbol} failed: ${result.error}`);
      return { ...member, ok: false, error: result.error };
    }
    const bars = result.rows.slice().sort((a, b) => a.date.localeCompare(b.date));
    const quality = evaluateBarQuality(bars, { expectedMinRows: 500 });
    const structurallyUsable =
      bars.length >= 500 &&
      quality.metrics.invalid_ohlc_rows === 0 &&
      quality.metrics.duplicate_date_count === 0 &&
      quality.metrics.non_monotonic_date === false;
    console.log(
      `[${index + 1}/${members.length}] ${member.symbol} rows=${bars.length} structural=${structurallyUsable}`
    );
    return { ...member, ok: structurallyUsable, bars, quality };
  });
}

function buildMatrices(fetched, schema) {
  return fetched
    .filter((item) => item.ok)
    .map((item) => ({
      symbol: item.symbol,
      industry: item.industry,
      matrix: buildMlFeatureMatrix(item.bars, {
        skip_sentiment: true,
        historical_training_use_fundamentals: false,
        historical_training_use_sentiment: false,
        feature_schema_version: schema
      })
    }))
    .filter((item) => item.matrix.usable);
}

function evaluateFeatureSet(dataset, featureSetName) {
  const folds = buildPurgedDateFolds(dataset.rows, {
    min_train_dates: 360,
    validation_dates: 40,
    test_dates: 60,
    step_dates: 60,
    purge_dates: 5,
    forward_horizon: 5
  });
  const foldResults = [];
  for (const fold of folds) {
    const output = runLightgbm({
      feature_names: dataset.feature_names,
      label_name: dataset.label_name,
      rows: dataset.rows,
      splits: { train: fold.train, validation: fold.validation, test: fold.test },
      lightgbm: {
        ...(config.ml_alpha?.lightgbm || {}),
        n_estimators: 160,
        early_stopping_rounds: 20
      },
      use_optuna: false,
      save_model: false
    });
    if (!output.ok) {
      foldResults.push({ fold: fold.fold, ok: false, error: output.error });
      continue;
    }
    const predictions = output.metrics?.test?.predictions?.y_pred || [];
    foldResults.push({
      fold: fold.fold,
      ok: true,
      train_end: fold.train_dates.at(-1),
      validation_start: fold.validation_dates[0],
      test_start: fold.test_dates[0],
      test_end: fold.test_dates.at(-1),
      purge_dates: fold.purge_dates,
      best_iteration: output.best_iteration,
      metrics: evaluateCrossSectionalPredictions(dataset.rows, fold.test, predictions, {
        top_fraction: 0.1,
        one_way_cost_bps: SETTINGS.one_way_cost_bps
      }),
      top_features: (output.feature_importance || []).slice(0, 10)
    });
  }
  const valid = foldResults.filter((fold) => fold.ok);
  const values = (key) => valid.map((fold) => fold.metrics[key]).filter(Number.isFinite);
  const rankIc = values("mean_daily_rank_ic");
  const afterCost = values("mean_top_excess_after_cost");
  const summary = {
    fold_count: foldResults.length,
    valid_fold_count: valid.length,
    mean_daily_rank_ic: mean(rankIc),
    median_fold_rank_ic: median(rankIc),
    worst_fold_rank_ic: rankIc.length ? Math.min(...rankIc) : null,
    positive_fold_ratio: rankIc.length ? rankIc.filter((value) => value > 0).length / rankIc.length : null,
    mean_top_excess_return: mean(values("mean_top_excess_return")),
    mean_long_short_return: mean(values("mean_long_short_return")),
    mean_top_turnover: mean(values("mean_top_turnover")),
    mean_top_excess_after_cost: mean(afterCost),
    positive_after_cost_fold_ratio:
      afterCost.length ? afterCost.filter((value) => value > 0).length / afterCost.length : null
  };
  const promotionChecks = {
    enough_folds: valid.length >= 3,
    mean_rank_ic: Number(summary.mean_daily_rank_ic) >= 0.03,
    median_rank_ic: Number(summary.median_fold_rank_ic) >= 0.02,
    worst_fold_floor: Number(summary.worst_fold_rank_ic) >= -0.03,
    positive_fold_coverage: Number(summary.positive_fold_ratio) >= 0.6,
    cost_adjusted_alpha: Number(summary.mean_top_excess_after_cost) > 0,
    cost_adjusted_fold_coverage: Number(summary.positive_after_cost_fold_ratio) >= 0.6
  };
  return {
    feature_set: featureSetName,
    summary,
    development_gate_passed: Object.values(promotionChecks).every(Boolean),
    promotion_checks: promotionChecks,
    folds: foldResults
  };
}

async function main() {
  if (!tushare.resolveTushareToken()) throw new Error("TUSHARE_TOKEN is not configured");
  console.log("Building point-in-time anchor candidates...");
  const candidates = buildAnchorCandidates();
  const core = buildCoreResearchPoolSnapshot(candidates, {
    as_of: SETTINGS.anchor_date,
    target_size: SETTINGS.target_size,
    max_size: SETTINGS.target_size,
    min_listed_days: 500,
    min_average_turnover_cny: 100_000_000,
    min_data_quality_score: 85
  });
  console.log(`Core snapshot ${core.version_id}: ${core.member_count} members`);

  const fetched = await fetchCoreBars(core.members);
  const usable = fetched.filter((item) => item.ok);
  if (usable.length < SETTINGS.minimum_cross_section) {
    throw new Error(`Only ${usable.length} usable symbols; need ${SETTINGS.minimum_cross_section}`);
  }

  const experiments = [];
  for (const [featureSetName, featureNames] of Object.entries(FEATURE_SETS)) {
    const schema = featureSetName === "v1_validated" ? "ml_features.v1" : "ml_features.v2";
    const matrices = buildMatrices(usable, schema);
    const dataset = buildCrossSectionalDataset(matrices, {
      minimum_cross_section: SETTINGS.minimum_cross_section,
      feature_names: featureNames,
      start_date: SETTINGS.anchor_date,
      end_date: SETTINGS.development_end,
      industry_neutral: false
    });
    console.log(
      `${featureSetName}: symbols=${matrices.length} dates=${dataset.date_count} rows=${dataset.row_count}`
    );
    experiments.push({
      ...evaluateFeatureSet(dataset, featureSetName),
      dataset: {
        schema: dataset.schema,
        row_count: dataset.row_count,
        date_count: dataset.date_count,
        feature_count: dataset.feature_names.length,
        feature_names: dataset.feature_names,
        hash: sha256(dataset.rows),
        skipped_date_count: dataset.skipped_dates.length
      }
    });
  }

  const eligible = experiments.filter((item) => item.development_gate_passed);
  const report = {
    schema: "ml_cross_sectional_development.v1",
    generated_at: new Date().toISOString(),
    banner: "BACKTEST / RESEARCH ONLY",
    simulation_only: true,
    settings: SETTINGS,
    sealed_outer_holdout_accessed: false,
    leakage_guard:
      "Core membership is anchored before every training row; pre-anchor bars are warmup only; all labels end before sealed_outer_start; folds split by date and purge >= forward horizon.",
    known_limitations: [
      "The first prototype uses one anchor snapshot rather than monthly historical reconstitution.",
      "Historical ST/name state is not available from stock_basic and current naming may differ from the anchor date.",
      "Liquidity uses the anchor trading-day amount rather than a trailing point-in-time average."
    ],
    core_universe: {
      ...core,
      member_data: core.members.map((member) => ({
        ...member,
        fetched_ok: fetched.find((item) => item.symbol === member.symbol)?.ok === true,
        row_count: fetched.find((item) => item.symbol === member.symbol)?.bars?.length || 0
      }))
    },
    usable_symbol_count: usable.length,
    experiments,
    recommendation: eligible.length
      ? {
          decision: "development_gate_passed_candidate_requires_sealed_review",
          candidates: eligible.map((item) => item.feature_set)
        }
      : {
          decision: "no_candidate_passed_keep_validated_v1_production_default",
          candidates: []
        }
  };
  const output = runtimePath("reports", "ml_cross_sectional_development_2026-07-24.json");
  writeJsonAtomic(output, report);
  console.log(JSON.stringify({ output, recommendation: report.recommendation, experiments: experiments.map((x) => ({
    feature_set: x.feature_set,
    development_gate_passed: x.development_gate_passed,
    summary: x.summary,
    promotion_checks: x.promotion_checks
  })) }, null, 2));
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
