#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const config = require("../config.json");
const tushare = require("../tushare_provider");
const { evaluateBarQuality } = require("../data_provider");
const { readJson, writeJsonAtomic } = require("../atomic_json_store");
const { runtimePath } = require("../runtime_paths");
const {
  buildMlFeatureSupersetMatrix,
  projectTrainingFeatureMatrix,
  FEATURE_SUPERSET_SCHEMA_VERSION,
  createRegimeFeatureCache
} = require("../research/ml_feature_builder");
const { buildStabilizedMonthlyCoreResearchUniverse } = require("../research/research_universe");
const { buildPitSecurityMeta } = require("../research/pit_security_meta");
const { buildCrossSectionalDataset } = require("../research/cross_sectional_dataset");
const {
  mean,
  median,
  buildPurgedDateFolds,
  evaluateCrossSectionalPredictions,
  evaluateExecutableRebalancePortfolio
} = require("../research/cross_sectional_validation");
const { runLightgbm } = require("../research/ml_alpha_engine");
const { runCrossSectionalModelCompetition } = require("../research/cross_sectional_model_competition");

const SETTINGS = {
  first_rebalance_month: "2023-12",
  data_start: "2023-01-01",
  development_end: "2026-04-10",
  sealed_outer_start: "2026-04-20",
  target_size: 80,
  universe_entry_rank: 80,
  universe_exit_rank: 110,
  minimum_residence_months: 3,
  trailing_liquidity_days: 20,
  minimum_average_turnover_cny: 100_000_000,
  maximum_snapshot_close_cny: null,
  require_industry_constituent: true,
  sector_balanced: true,
  minimum_cross_section: 40,
  fetch_concurrency: 5,
  request_start_spacing_ms: 150,
  rebalance_every_dates: 5,
  top_n: 8,
  initial_capital: 1_000_000,
  cache_namespace: "monthly_pit_bars"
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

function compact(value) {
  return String(value || "").replace(/-/g, "");
}

function iso(value) {
  const raw = String(value || "");
  return /^\d{8}$/.test(raw)
    ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
    : raw.slice(0, 10);
}

function sha256(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function daysBetween(start, end) {
  return Math.floor(
    (new Date(`${end}T12:00:00Z`) - new Date(`${start}T12:00:00Z`)) / 86_400_000
  );
}

function isEligibleAshareBoard(symbol) {
  return /^(?:600|601|603|605|688|689)\d{3}\.SH$/.test(symbol) ||
    /^(?:000|001|002|003|300|301)\d{3}\.SZ$/.test(symbol);
}

function fetchStockHistory() {
  const rows = [];
  for (const status of ["L", "D", "P"]) {
    const result = tushare.requestSync(
      "stock_basic",
      { exchange: "", list_status: status },
      "ts_code,name,list_date,delist_date,list_status",
      { timeoutMs: 30000 }
    );
    if (!result.ok) throw new Error(`stock_basic ${status} failed: ${result.error}`);
    rows.push(...result.rows);
  }
  return rows.filter((row) => isEligibleAshareBoard(row.ts_code));
}

function eligibleOn(row, asOf, pointInTimeMeta) {
  const date = compact(asOf);
  const listed = String(row.list_date || "");
  const delisted = String(row.delist_date || "");
  const historicalName = pointInTimeMeta.resolve(row.ts_code, asOf).historical_name;
  return (
    listed &&
    listed <= date &&
    (!delisted || delisted > date) &&
    historicalName.name &&
    historicalName.is_st === false
  );
}

function fetchRebalanceCalendar() {
  const calendar = tushare.requestSync(
    "trade_cal",
    { exchange: "SSE", start_date: "20231101", end_date: compact(SETTINGS.development_end), is_open: "1" },
    "exchange,cal_date,is_open,pretrade_date",
    { timeoutMs: 30000 }
  );
  if (!calendar.ok) throw new Error(`trade_cal failed: ${calendar.error}`);
  const dates = calendar.rows.map((row) => iso(row.cal_date)).sort();
  const monthLast = new Map();
  dates.forEach((date) => monthLast.set(date.slice(0, 7), date));
  const snapshots = [];
  for (const [month, asOf] of [...monthLast.entries()].sort()) {
    if (month < SETTINGS.first_rebalance_month) continue;
    const position = dates.indexOf(asOf);
    const effectiveFrom = dates[position + 1];
    if (!effectiveFrom || effectiveFrom > SETTINGS.development_end) continue;
    snapshots.push({ month, as_of: asOf, effective_from: effectiveFrom });
  }
  return { dates, snapshots };
}

function fetchPaged(apiName, fields, pageSize) {
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = tushare.requestSync(
      apiName,
      { limit: pageSize, offset },
      fields,
      { timeoutMs: 30000 }
    );
    if (!page.ok) throw new Error(`${apiName} offset=${offset} failed: ${page.error}`);
    rows.push(...page.rows);
    if (page.rows.length < pageSize) break;
  }
  return rows;
}

function fetchPointInTimeMeta() {
  const nameRows = fetchPaged(
    "namechange",
    "ts_code,name,start_date,end_date,ann_date,change_reason",
    10000
  );
  const industryRows = fetchPaged(
    "index_member_all",
    "l1_code,l1_name,l2_code,l2_name,l3_code,l3_name,ts_code,name,in_date,out_date,is_new",
    3000
  );
  return buildPitSecurityMeta(nameRows, industryRows);
}

async function mapConcurrent(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function runner() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runner));
  return results;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function liquidityCachePath(asOf) {
  return runtimePath("datasets", "monthly_pit_liquidity", `${asOf}.json`);
}

async function fetchTrailingLiquiditySnapshots(schedule, tradingDates) {
  const snapshots = [];
  let lastRequestStartedAt = 0;
  for (let snapshotIndex = 0; snapshotIndex < schedule.length; snapshotIndex += 1) {
    const entry = schedule[snapshotIndex];
    const cacheFile = liquidityCachePath(entry.as_of);
    const cached = readJson(cacheFile, null);
    if (
      ["tushare_market_trailing_liquidity.v1", "tushare_market_trailing_liquidity.v2"].includes(cached?.schema) &&
      cached.lookback_days === SETTINGS.trailing_liquidity_days &&
      Array.isArray(cached.rows)
    ) {
      let cachedRows = cached.rows;
      if (!cachedRows.every((row) => Number.isFinite(Number(row.last_price)))) {
        const waitMs = SETTINGS.request_start_spacing_ms - (Date.now() - lastRequestStartedAt);
        if (waitMs > 0) await sleep(waitMs);
        lastRequestStartedAt = Date.now();
        const closes = await tushare.requestAsync(
          "daily",
          { trade_date: compact(entry.as_of) },
          "ts_code,trade_date,close",
          { timeoutMs: 30000 }
        );
        if (!closes.ok) throw new Error(`daily close backfill ${entry.as_of} failed: ${closes.error}`);
        const closeBySymbol = new Map(closes.rows.map((row) => [row.ts_code, Number(row.close)]));
        cachedRows = cachedRows.map((row) => ({
          ...row,
          last_price: Number.isFinite(closeBySymbol.get(row.symbol))
            ? closeBySymbol.get(row.symbol)
            : null
        }));
        writeJsonAtomic(cacheFile, { ...cached, schema: "tushare_market_trailing_liquidity.v2", rows: cachedRows });
      }
      snapshots.push({ ...entry, liquidity_rows: cachedRows, cache_hit: true });
      console.log(`[liquidity ${snapshotIndex + 1}/${schedule.length}] ${entry.as_of} cache=true price=true`);
      continue;
    }
    const position = tradingDates.indexOf(entry.as_of);
    const windowDates = tradingDates.slice(
      position - SETTINGS.trailing_liquidity_days + 1,
      position + 1
    );
    if (windowDates.length < SETTINGS.trailing_liquidity_days) {
      throw new Error(`Insufficient liquidity window for ${entry.as_of}`);
    }
    const totals = new Map();
    for (const date of windowDates) {
      const waitMs = SETTINGS.request_start_spacing_ms - (Date.now() - lastRequestStartedAt);
      if (waitMs > 0) await sleep(waitMs);
      lastRequestStartedAt = Date.now();
      const daily = await tushare.requestAsync(
        "daily",
        { trade_date: compact(date) },
        "ts_code,trade_date,close,vol,amount",
        { timeoutMs: 30000 }
      );
      if (!daily.ok) throw new Error(`daily liquidity ${date} failed: ${daily.error}`);
      for (const row of daily.rows) {
        const amount = Number(row.amount) * 1000;
        if (!Number.isFinite(amount)) continue;
        const current = totals.get(row.ts_code) || { symbol: row.ts_code, sum: 0, count: 0, last_price: null };
        current.sum += amount;
        current.count += 1;
        if (date === entry.as_of && Number.isFinite(Number(row.close))) {
          current.last_price = Number(row.close);
        }
        totals.set(row.ts_code, current);
      }
    }
    const rows = [...totals.values()]
      .filter((row) => row.count === SETTINGS.trailing_liquidity_days)
      .map((row) => ({
        symbol: row.symbol,
        observation_count: row.count,
        average_turnover_cny: row.sum / row.count,
        last_price: row.last_price
      }));
    writeJsonAtomic(cacheFile, {
      schema: "tushare_market_trailing_liquidity.v2",
      as_of: entry.as_of,
      lookback_days: SETTINGS.trailing_liquidity_days,
      window_start: windowDates[0],
      window_end: windowDates.at(-1),
      generated_at: new Date().toISOString(),
      rows
    });
    snapshots.push({ ...entry, liquidity_rows: rows, cache_hit: false });
    console.log(`[liquidity ${snapshotIndex + 1}/${schedule.length}] ${entry.as_of} rows=${rows.length}`);
  }
  return snapshots;
}

function barsCachePath(symbol) {
  return runtimePath("datasets", SETTINGS.cache_namespace, `${symbol}.json`);
}

function hasUsableBarsCache(symbol) {
  const cached = readJson(barsCachePath(symbol), null);
  return Boolean(
    cached?.schema === "tushare_raw_adjusted_bars.v1" &&
      cached.data_start === SETTINGS.data_start &&
      cached.development_end === SETTINGS.development_end &&
      Array.isArray(cached.raw) &&
      Array.isArray(cached.adjusted)
  );
}

async function fetchRawAndAdjusted(symbol) {
  const cacheFile = barsCachePath(symbol);
  const cached = readJson(cacheFile, null);
  if (
    cached?.schema === "tushare_raw_adjusted_bars.v1" &&
    cached.data_start === SETTINGS.data_start &&
    cached.development_end === SETTINGS.development_end &&
    Array.isArray(cached.raw) &&
    Array.isArray(cached.adjusted)
  ) {
    return { ok: true, raw: cached.raw, adjusted: cached.adjusted, cache_hit: true };
  }
  const params = {
    ts_code: symbol,
    start_date: compact(SETTINGS.data_start),
    end_date: compact(SETTINGS.development_end)
  };
  let daily;
  let adjustments;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    [daily, adjustments] = await Promise.all([
      tushare.requestAsync("daily", params, "ts_code,trade_date,open,high,low,close,vol,amount", { timeoutMs: 30000 }),
      tushare.requestAsync("adj_factor", params, "ts_code,trade_date,adj_factor", { timeoutMs: 30000 })
    ]);
    const rateLimited = /频率超限|rate limit/i.test(`${daily?.error || ""} ${adjustments?.error || ""}`);
    if (!rateLimited || attempt === 3) break;
    console.log(`[rate-limit] ${symbol} attempt=${attempt}; cooling down 65s`);
    await sleep(65_000);
  }
  if (!daily.ok) return daily;
  if (!adjustments.ok) return adjustments;
  const raw = tushare.normalizeDailyRows(daily.rows, [], "raw");
  const adjusted = tushare.normalizeDailyRows(daily.rows, adjustments.rows, "adjusted");
  if (!raw.ok || !adjusted.ok) return { ok: false, error: raw.error || adjusted.error };
  const payload = {
    schema: "tushare_raw_adjusted_bars.v1",
    symbol,
    data_start: SETTINGS.data_start,
    development_end: SETTINGS.development_end,
    generated_at: new Date().toISOString(),
    source: "tushare",
    raw: raw.rows.slice().sort((a, b) => a.date.localeCompare(b.date)),
    adjusted: adjusted.rows.slice().sort((a, b) => a.date.localeCompare(b.date))
  };
  writeJsonAtomic(cacheFile, payload);
  return {
    ok: true,
    raw: payload.raw,
    adjusted: payload.adjusted,
    cache_hit: false
  };
}

async function fetchUnionBars(universe, stockRows) {
  const meta = new Map();
  const stockBySymbol = new Map(stockRows.map((row) => [row.ts_code, row]));
  for (const snapshot of universe.snapshots) {
    for (const member of snapshot.members) {
      meta.set(member.symbol, {
        ...member,
        list_date: iso(stockBySymbol.get(member.symbol)?.list_date)
      });
    }
  }
  const symbols = [...meta.keys()].sort();
  console.log(`Monthly member union=${symbols.length}`);
  const startedAt = Date.now();
  let networkOrdinal = 0;
  const fetched = await mapConcurrent(symbols, SETTINGS.fetch_concurrency, async (symbol, index) => {
    if (!hasUsableBarsCache(symbol)) {
      const ordinal = networkOrdinal++;
      const earliestStart = startedAt + ordinal * SETTINGS.request_start_spacing_ms;
      const waitMs = earliestStart - Date.now();
      if (waitMs > 0) await sleep(waitMs);
    }
    const result = await fetchRawAndAdjusted(symbol);
    if (!result.ok) {
      console.log(`[bars ${index + 1}/${symbols.length}] ${symbol} failed: ${result.error}`);
      return { ...meta.get(symbol), symbol, ok: false, error: result.error };
    }
    const quality = evaluateBarQuality(result.adjusted, { expectedMinRows: 300 });
    const structurallyUsable =
      result.adjusted.length >= 300 &&
      quality.metrics.invalid_ohlc_rows === 0 &&
      quality.metrics.duplicate_date_count === 0 &&
      quality.metrics.non_monotonic_date === false;
    if ((index + 1) % 20 === 0 || index + 1 === symbols.length) {
      console.log(
        `[bars ${index + 1}/${symbols.length}] usable=${structurallyUsable} cache=${result.cache_hit === true}`
      );
    }
    return {
      ...meta.get(symbol),
      symbol,
      ok: structurallyUsable,
      raw: result.raw,
      adjusted: result.adjusted,
      quality
    };
  });
  return fetched;
}

function constructMonthlyUniverse(liquiditySnapshots, stockRows, pointInTimeMeta) {
  const stockBySymbol = new Map(stockRows.map((row) => [row.ts_code, row]));
  const monthlyCandidates = liquiditySnapshots.map((snapshot) => ({
    as_of: snapshot.as_of,
    effective_from: snapshot.effective_from,
    candidates: snapshot.liquidity_rows
      .map((liquidity) => {
        const stock = stockBySymbol.get(liquidity.symbol);
        if (!stock || !eligibleOn(stock, snapshot.as_of, pointInTimeMeta)) return null;
        const pit = pointInTimeMeta.resolve(liquidity.symbol, snapshot.as_of);
        const industry = pit.historical_industry.l1_name;
        return {
          symbol: liquidity.symbol,
          name: pit.historical_name.name,
          industry,
          list_date: iso(stock.list_date),
          listed_days: daysBetween(iso(stock.list_date), snapshot.as_of),
          average_turnover_cny: liquidity.average_turnover_cny,
          data_quality_score: 100,
          trade_status: liquidity.observation_count === SETTINGS.trailing_liquidity_days ? "1" : "0",
          historical_name_source: pit.historical_name.source,
          historical_industry_source: pit.historical_industry.source,
          last_price: liquidity.last_price,
          index_constituent: Boolean(industry),
          constituent_source: industry ? "tushare_index_member_all_sw_l1_pit" : null
        };
      })
      .filter(Boolean)
  }));
  return buildStabilizedMonthlyCoreResearchUniverse(monthlyCandidates, {
    target_size: SETTINGS.target_size,
    entry_rank: SETTINGS.universe_entry_rank,
    exit_rank: SETTINGS.universe_exit_rank,
    minimum_residence_months: SETTINGS.minimum_residence_months,
    max_size: SETTINGS.universe_exit_rank,
    min_listed_days: 500,
    min_average_turnover_cny: SETTINGS.minimum_average_turnover_cny,
    min_data_quality_score: 85,
    require_index_constituent: SETTINGS.require_industry_constituent,
    sector_balanced: SETTINGS.sector_balanced
  });
}

function buildMatrices(fetched, schema, allowedSymbols = null, shared = {}) {
  return fetched
    .filter((item) => item.ok && (!allowedSymbols || allowedSymbols.has(item.symbol)))
    .map((item) => {
      const supersetMatrix = buildMlFeatureSupersetMatrix(item.adjusted, {
        skip_sentiment: true,
        historical_training_use_fundamentals: false,
        historical_training_use_sentiment: false,
        feature_schema_version: FEATURE_SUPERSET_SCHEMA_VERSION,
        regime_feature_cache: shared.regime_feature_cache || null
      });
      const projected = projectTrainingFeatureMatrix(
        supersetMatrix,
        schema === "ml_features.v1" ? FEATURE_SETS.v1_validated : FEATURE_SETS.v2_lean
      );
      return {
        symbol: item.symbol,
        industry: item.industry,
        matrix: {
          ...supersetMatrix,
          ...projected,
          feature_schema_version: schema
        }
      };
    })
    .filter((item) => item.matrix.usable);
}

function summarizeUniverse(universe) {
  const churn = [];
  for (let index = 1; index < universe.snapshots.length; index += 1) {
    const previous = new Set(universe.snapshots[index - 1].members.map((row) => row.symbol));
    const current = new Set(universe.snapshots[index].members.map((row) => row.symbol));
    const retained = [...current].filter((symbol) => previous.has(symbol)).length;
    churn.push(1 - retained / Math.max(1, current.size));
  }
  return {
    snapshot_count: universe.snapshot_count,
    min_members: Math.min(...universe.snapshots.map((snapshot) => snapshot.member_count)),
    max_members: Math.max(...universe.snapshots.map((snapshot) => snapshot.member_count)),
    mean_monthly_churn: mean(churn),
    max_monthly_churn: churn.length ? Math.max(...churn) : null,
    mean_monthly_entries: mean(
      universe.snapshots.slice(1).map((snapshot) => snapshot.turnover?.entered_count ?? 0)
    ),
    total_exits: universe.snapshots
      .slice(1)
      .reduce((sum, snapshot) => sum + Number(snapshot.turnover?.exited_count ?? 0), 0)
  };
}

function evaluateFeatureSet(dataset, featureSetName, rawBarsBySymbol) {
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
      save_model: false,
      timeout_ms: 300000
    });
    if (!output.ok) {
      foldResults.push({ fold: fold.fold, ok: false, error: output.error });
      continue;
    }
    const predictions = output.metrics?.test?.predictions?.y_pred || [];
    const statistical = evaluateCrossSectionalPredictions(dataset.rows, fold.test, predictions, {
      top_fraction: 0.1,
      one_way_cost_bps: 15
    });
    const executable = evaluateExecutableRebalancePortfolio(
      dataset.rows,
      fold.test,
      predictions,
      rawBarsBySymbol,
      {
        rebalance_every_dates: SETTINGS.rebalance_every_dates,
        top_n: SETTINGS.top_n,
        initial_capital: SETTINGS.initial_capital
      }
    );
    foldResults.push({
      fold: fold.fold,
      ok: true,
      train_end: fold.train_dates.at(-1),
      test_start: fold.test_dates[0],
      test_end: fold.test_dates.at(-1),
      purge_dates: fold.purge_dates,
      best_iteration: output.best_iteration,
      statistical,
      executable,
      top_features: (output.feature_importance || []).slice(0, 10)
    });
  }
  const valid = foldResults.filter((fold) => fold.ok);
  const values = (path) =>
    valid.map((fold) => path.split(".").reduce((value, key) => value?.[key], fold)).filter(Number.isFinite);
  const rankIc = values("statistical.mean_daily_rank_ic");
  const executableExcess = values("executable.cumulative_excess_return");
  const summary = {
    fold_count: foldResults.length,
    valid_fold_count: valid.length,
    mean_daily_rank_ic: mean(rankIc),
    median_fold_rank_ic: median(rankIc),
    worst_fold_rank_ic: rankIc.length ? Math.min(...rankIc) : null,
    positive_fold_ratio: rankIc.length ? rankIc.filter((value) => value > 0).length / rankIc.length : null,
    mean_executable_cumulative_return: mean(values("executable.cumulative_return")),
    mean_executable_cumulative_excess: mean(executableExcess),
    positive_executable_excess_fold_ratio:
      executableExcess.length
        ? executableExcess.filter((value) => value > 0).length / executableExcess.length
        : null,
    mean_executable_max_drawdown: mean(values("executable.max_drawdown")),
    total_blocked_entries: values("executable.blocked_entries").reduce((sum, value) => sum + value, 0),
    total_blocked_exits: values("executable.blocked_exits").reduce((sum, value) => sum + value, 0)
  };
  const checks = {
    enough_folds: valid.length >= 3,
    mean_rank_ic: Number(summary.mean_daily_rank_ic) >= 0.03,
    median_rank_ic: Number(summary.median_fold_rank_ic) >= 0.02,
    worst_fold_floor: Number(summary.worst_fold_rank_ic) >= -0.03,
    positive_fold_coverage: Number(summary.positive_fold_ratio) >= 0.6,
    executable_excess: Number(summary.mean_executable_cumulative_excess) > 0,
    executable_fold_coverage: Number(summary.positive_executable_excess_fold_ratio) >= 0.6
  };
  return {
    feature_set: featureSetName,
    development_gate_passed: Object.values(checks).every(Boolean),
    summary,
    promotion_checks: checks,
    folds: foldResults
  };
}

async function main() {
  if (!tushare.resolveTushareToken()) throw new Error("TUSHARE_TOKEN is not configured");
  const stocks = fetchStockHistory();
  const pointInTimeMeta = fetchPointInTimeMeta();
  const calendar = fetchRebalanceCalendar();
  const liquiditySnapshots = await fetchTrailingLiquiditySnapshots(calendar.snapshots, calendar.dates);
  const universe = constructMonthlyUniverse(liquiditySnapshots, stocks, pointInTimeMeta);
  const fetched = await fetchUnionBars(universe, stocks);
  const universeSummary = summarizeUniverse(universe);
  const allMembers = universe.snapshots.flatMap((snapshot) => snapshot.members);
  const industryCoverage =
    allMembers.length ? allMembers.filter((member) => member.industry).length / allMembers.length : null;
  console.log(JSON.stringify({ universe: universeSummary }, null, 2));

  const rawBarsBySymbol = Object.fromEntries(
    fetched.filter((item) => item.ok).map((item) => [item.symbol, item.raw])
  );
  const memberUnion = new Set(
    universe.snapshots.flatMap((snapshot) => snapshot.members.map((member) => member.symbol))
  );
  const experiments = [];
  const sharedFeatureState = {
    regime_feature_cache: createRegimeFeatureCache(),
    superset_schema: FEATURE_SUPERSET_SCHEMA_VERSION
  };
  const supersetMatrices = buildMatrices(fetched, "ml_features.v2", memberUnion, sharedFeatureState);
  for (const [featureSetName, features] of Object.entries(FEATURE_SETS)) {
    const schema = featureSetName === "v1_validated" ? "ml_features.v1" : "ml_features.v2";
    const matrices = supersetMatrices
      .map((item) => ({
        ...item,
        matrix: {
          ...item.matrix,
          training_feature_names: features.slice(),
          feature_schema_version: schema,
          projected_from_superset: true
        }
      }))
      .filter((item) => item.matrix.usable);
    const dataset = buildCrossSectionalDataset(matrices, {
      minimum_cross_section: SETTINGS.minimum_cross_section,
      feature_names: features,
      start_date: universe.first_effective_from,
      end_date: SETTINGS.development_end,
      universe_snapshots: universe.snapshots,
      industry_resolver: (symbol, date) =>
        pointInTimeMeta.resolve(symbol, date).historical_industry.l1_name,
      industry_neutral: true
    });
    console.log(`${featureSetName}: dates=${dataset.date_count} rows=${dataset.row_count}`);
    const legacyEvaluation = evaluateFeatureSet(dataset, featureSetName, rawBarsBySymbol);
    const modelCompetition = schema === "ml_features.v2"
      ? runCrossSectionalModelCompetition(
          dataset,
          buildPurgedDateFolds(dataset.rows, {
            min_train_dates: 360,
            validation_dates: 40,
            test_dates: 60,
            step_dates: 60,
            purge_dates: 5,
            forward_horizon: 5
          }),
          rawBarsBySymbol,
          {
            label_name: dataset.rank_label_name,
            feature_schema: schema,
            top_fraction: 0.1,
            one_way_cost_bps: 15,
            rebalance_every_dates: SETTINGS.rebalance_every_dates,
            top_n: SETTINGS.top_n,
            initial_capital: SETTINGS.initial_capital,
            lightgbm: { ...(config.ml_alpha?.lightgbm || {}), n_estimators: 160, early_stopping_rounds: 20 }
          }
        )
      : null;
    experiments.push({
      ...legacyEvaluation,
      model_competition: modelCompetition,
      dataset: {
        row_count: dataset.row_count,
        date_count: dataset.date_count,
        feature_count: dataset.feature_names.length,
        hash: sha256(dataset.rows),
        benchmark: dataset.benchmark,
        universe_snapshot_count: dataset.universe_snapshot_count
      }
    });
  }

  const eligible = experiments.filter((item) => item.development_gate_passed);
  const report = {
    schema: "ml_monthly_pit_cross_sectional_development.v2",
    generated_at: new Date().toISOString(),
    banner: "BACKTEST / RESEARCH ONLY",
    simulation_only: true,
    sealed_outer_holdout_accessed: false,
    settings: SETTINGS,
    leakage_guard:
      "Monthly membership uses only month-end information, including point-in-time SW L1 membership, becomes effective on the next trading session, and trailing liquidity uses bars available by snapshot as_of. Share price is retained as metadata and is not an eligibility gate. All model data ends before sealed_outer_start.",
    execution_guard:
      "Signals form after T close; fills occur at T+1 open; portfolios rebalance every five test dates; 100-share lots, suspension/limit locks, slippage, commission minimums, and sell stamp duty are applied.",
    known_limitations: [
      "The executable evaluator fully liquidates and rebuilds the portfolio every rebalance, which is conservative on costs.",
      "Model competition is development-only. Its winner remains Shadow and cannot consume the already sealed 2026Q2 holdout again."
    ],
    historical_meta: {
      name_interval_count: pointInTimeMeta.name_interval_count,
      industry_interval_count: pointInTimeMeta.industry_interval_count,
      name_symbol_count: pointInTimeMeta.name_symbol_count,
      industry_symbol_count: pointInTimeMeta.industry_symbol_count,
      member_industry_coverage: industryCoverage,
      st_name_policy: "require_tushare_namechange_interval_at_snapshot",
      industry_policy: "resolve_tushare_index_member_all_interval_per_row_date"
    },
    liquidity_policy: {
      source: "tushare_daily_full_market",
      prefilter: null,
      lookback_trading_days: SETTINGS.trailing_liquidity_days,
      required_observations: SETTINGS.trailing_liquidity_days
    },
    constituent_policy: {
      source: "tushare_index_member_all_sw_l1_point_in_time",
      maximum_snapshot_close_cny: SETTINGS.maximum_snapshot_close_cny,
      sector_balanced: SETTINGS.sector_balanced,
      leadership_order: "industry_rank_by_trailing_turnover_when_historical_market_cap_is_unavailable",
      shared_model_universe: ["ridge", "elastic_net", "lightgbm", "shallow_mlp"]
    },
    universe_stability_policy: universe.stability_policy,
    universe_summary: universeSummary,
    universe,
    fetched_union_count: fetched.length,
    usable_union_count: fetched.filter((item) => item.ok).length,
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
  const output = runtimePath("reports", "ml_monthly_pit_cross_sectional_development_2026-07-24.json");
  writeJsonAtomic(output, report);
  console.log(JSON.stringify({
    output,
    recommendation: report.recommendation,
    universe_summary: universeSummary,
    experiments: experiments.map((item) => ({
      feature_set: item.feature_set,
      development_gate_passed: item.development_gate_passed,
      summary: item.summary,
      promotion_checks: item.promotion_checks
    }))
  }, null, 2));
}

function applySettings(overrides = {}) {
  Object.assign(SETTINGS, overrides);
  return { ...SETTINGS };
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  SETTINGS,
  FEATURE_SETS,
  applySettings,
  sha256,
  fetchStockHistory,
  fetchPointInTimeMeta,
  fetchRebalanceCalendar,
  fetchTrailingLiquiditySnapshots,
  constructMonthlyUniverse,
  fetchUnionBars,
  buildMatrices,
  summarizeUniverse
};
