const { compareStrategiesFast, getStrategyNames } = require("./backtest");

const DEFAULT_THRESHOLDS = Object.freeze({
  minimum_successful_symbols: 30,
  minimum_total_trades: 100,
  minimum_closed_round_trips: 100,
  minimum_symbols_with_trades: 15,
  minimum_entry_regimes: 2,
  maximum_failure_ratio: 0.1
});

function finite(values) {
  return values.map(Number).filter(Number.isFinite);
}

function percentile(values, q) {
  const sorted = finite(values).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  const value = sorted[lower] + (sorted[upper] - sorted[lower]) * (pos - lower);
  return Number(value.toFixed(4));
}

function distribution(values) {
  const clean = finite(values);
  if (!clean.length) return { count: 0, mean: null, median: null, p25: null, p75: null, min: null, max: null };
  return {
    count: clean.length,
    mean: Number((clean.reduce((sum, value) => sum + value, 0) / clean.length).toFixed(4)),
    median: percentile(clean, 0.5),
    p25: percentile(clean, 0.25),
    p75: percentile(clean, 0.75),
    min: Number(Math.min(...clean).toFixed(4)),
    max: Number(Math.max(...clean).toFixed(4))
  };
}

function contributionConcentration(runs) {
  const positive = runs
    .map((run) => ({ symbol: run.symbol, value: Math.max(0, Number(run.total_return_pct) || 0) }))
    .filter((item) => item.value > 0)
    .sort((a, b) => b.value - a.value);
  const positiveTotal = positive.reduce((sum, item) => sum + item.value, 0);
  const absolute = runs.map((run) => Math.abs(Number(run.total_return_pct) || 0));
  const absoluteTotal = absolute.reduce((sum, value) => sum + value, 0);
  return {
    method: "cross_symbol_total_return_pct",
    positive_contributor_count: positive.length,
    top_1_positive_share: positiveTotal ? Number((positive[0].value / positiveTotal).toFixed(4)) : null,
    top_3_positive_share: positiveTotal
      ? Number((positive.slice(0, 3).reduce((sum, item) => sum + item.value, 0) / positiveTotal).toFixed(4))
      : null,
    absolute_return_hhi: absoluteTotal
      ? Number(absolute.reduce((sum, value) => sum + (value / absoluteTotal) ** 2, 0).toFixed(4))
      : null,
    top_positive_symbols: positive.slice(0, 3)
  };
}

function aggregateRegimes(runs) {
  const buckets = new Map();
  for (const run of runs) {
    for (const item of run.trade_regime_summary?.buckets || []) {
      const regime = item.regime || "unknown";
      const bucket = buckets.get(regime) || {
        regime,
        entry_count: 0,
        exit_count: 0,
        closed_round_trips: 0,
        realized_pnl_cny: 0,
        winning_round_trips: 0,
        symbol_count: 0
      };
      bucket.entry_count += Number(item.entry_count || 0);
      bucket.exit_count += Number(item.exit_count || 0);
      bucket.closed_round_trips += Number(item.closed_round_trips || 0);
      bucket.realized_pnl_cny += Number(item.realized_pnl_cny || 0);
      bucket.winning_round_trips += Number(item.winning_round_trips || 0);
      bucket.symbol_count += 1;
      buckets.set(regime, bucket);
    }
  }
  return [...buckets.values()]
    .map((bucket) => ({
      ...bucket,
      realized_pnl_cny: Number(bucket.realized_pnl_cny.toFixed(2)),
      win_rate_pct: bucket.closed_round_trips
        ? Number(((bucket.winning_round_trips / bucket.closed_round_trips) * 100).toFixed(2))
        : null
    }))
    .sort((a, b) => b.entry_count - a.entry_count || a.regime.localeCompare(b.regime));
}

function assessEvidence({ runs, requestedSymbols, failedSymbols, regimes, thresholds, integrity }) {
  const successfulSymbols = new Set(runs.map((run) => run.symbol).filter(Boolean)).size;
  const totalTrades = runs.reduce((sum, run) => sum + Number(run.trade_count || 0), 0);
  const closedRoundTrips = runs.reduce((sum, run) => sum + Number(run.closed_round_trips || 0), 0);
  const symbolsWithTrades = new Set(
    runs.filter((run) => Number(run.trade_count || 0) > 0).map((run) => run.symbol).filter(Boolean)
  ).size;
  const observedRegimes = regimes.filter((item) => item.regime !== "unknown" && item.entry_count > 0).length;
  const failureRatio = requestedSymbols ? failedSymbols / requestedSymbols : 1;
  const checks = {
    successful_symbols: { pass: successfulSymbols >= thresholds.minimum_successful_symbols, value: successfulSymbols, threshold: thresholds.minimum_successful_symbols },
    total_trades: { pass: totalTrades >= thresholds.minimum_total_trades, value: totalTrades, threshold: thresholds.minimum_total_trades },
    closed_round_trips: { pass: closedRoundTrips >= thresholds.minimum_closed_round_trips, value: closedRoundTrips, threshold: thresholds.minimum_closed_round_trips },
    symbols_with_trades: { pass: symbolsWithTrades >= thresholds.minimum_symbols_with_trades, value: symbolsWithTrades, threshold: thresholds.minimum_symbols_with_trades },
    entry_regimes: { pass: observedRegimes >= thresholds.minimum_entry_regimes, value: observedRegimes, threshold: thresholds.minimum_entry_regimes },
    failure_ratio: { pass: failureRatio <= thresholds.maximum_failure_ratio, value: Number(failureRatio.toFixed(4)), threshold: thresholds.maximum_failure_ratio },
    point_in_time_history: { pass: integrity.point_in_time_history === true, value: integrity.point_in_time_history === true, threshold: true },
    sealed_out_of_sample: { pass: integrity.sealed_out_of_sample === true, value: integrity.sealed_out_of_sample === true, threshold: true }
  };
  const feasibilityKeys = ["successful_symbols", "total_trades", "closed_round_trips", "symbols_with_trades", "entry_regimes", "failure_ratio"];
  const feasibilityReady = feasibilityKeys.every((key) => checks[key].pass);
  return {
    evidence_status: feasibilityReady ? "FEASIBILITY_EVIDENCE_READY" : "INSUFFICIENT_EVIDENCE",
    promotion_eligible: false,
    admission_decision_eligible: Object.values(checks).every((check) => check.pass),
    checks,
    note: "Passing feasibility checks is not proof of alpha and never promotes a strategy automatically."
  };
}

function summarizeStrategy(strategy, runs, context) {
  const regimes = aggregateRegimes(runs);
  const assessment = assessEvidence({ ...context, runs, regimes });
  const totalTrades = runs.reduce((sum, run) => sum + Number(run.trade_count || 0), 0);
  const totalEntries = regimes.reduce((sum, item) => sum + item.entry_count, 0);
  const closedRoundTrips = runs.reduce((sum, run) => sum + Number(run.closed_round_trips || 0), 0);
  const openLotsAtEnd = runs.reduce((sum, run) => sum + Number(run.trade_regime_summary?.open_lot_count || 0), 0);
  return {
    strategy,
    registry_status: "baseline_only",
    run_count: runs.length,
    unique_symbol_count: new Set(runs.map((run) => run.symbol).filter(Boolean)).size,
    symbols_with_trades: new Set(
      runs.filter((run) => Number(run.trade_count || 0) > 0).map((run) => run.symbol).filter(Boolean)
    ).size,
    total_trades: totalTrades,
    closed_round_trips: closedRoundTrips,
    trade_completion: {
      entry_count: totalEntries,
      closed_round_trips: closedRoundTrips,
      open_lots_at_end: openLotsAtEnd,
      closure_ratio: totalEntries ? Number((closedRoundTrips / totalEntries).toFixed(4)) : null,
      interpretation: "Total return includes marked-to-market open positions; regime realized PnL covers closed FIFO lots only."
    },
    positive_symbol_ratio: runs.length
      ? Number((runs.filter((run) => Number(run.total_return_pct) > 0).length / runs.length).toFixed(4))
      : null,
    total_return_pct: distribution(runs.map((run) => run.total_return_pct)),
    max_drawdown_pct: distribution(runs.map((run) => run.max_drawdown_pct)),
    sharpe_ratio: distribution(runs.map((run) => run.sharpe_ratio)),
    profit_factor: distribution(runs.map((run) => run.profit_factor)),
    contribution_concentration: contributionConcentration(runs),
    entry_regime_evidence: regimes,
    evidence_assessment: assessment,
    by_symbol: runs.map((run) => ({
      symbol: run.symbol,
      total_return_pct: run.total_return_pct,
      max_drawdown_pct: run.max_drawdown_pct,
      sharpe_ratio: run.sharpe_ratio,
      profit_factor: run.profit_factor,
      trade_count: run.trade_count,
      closed_round_trips: run.closed_round_trips,
      data_source: run.data_source,
      final_regime: run.regime?.regime || null,
      segment_start: run.segment_start || null,
      segment_end: run.segment_end || null,
      universe_version_id: run.universe_version_id || null
    }))
  };
}

function previousDay(date) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

function buildMonthlyPitJobs(universe, startDate, endDate, limit = null) {
  const snapshots = (universe?.snapshots || []).slice().sort((a, b) =>
    String(a.effective_from || a.as_of).localeCompare(String(b.effective_from || b.as_of))
  );
  const jobs = [];
  for (let index = 0; index < snapshots.length; index += 1) {
    const snapshot = snapshots[index];
    const effectiveFrom = snapshot.effective_from || snapshot.as_of;
    const nextEffective = snapshots[index + 1]?.effective_from || snapshots[index + 1]?.as_of;
    const segmentStart = effectiveFrom < startDate ? startDate : effectiveFrom;
    const naturalEnd = nextEffective ? previousDay(nextEffective) : endDate;
    const segmentEnd = naturalEnd > endDate ? endDate : naturalEnd;
    if (!segmentStart || !segmentEnd || segmentStart > segmentEnd) continue;
    const members = (snapshot.members || []).slice(0, limit || undefined);
    for (const member of members) {
      const symbol = String(member?.symbol || member || "").trim();
      if (!symbol) continue;
      jobs.push({
        symbol,
        startDate: segmentStart,
        endDate: segmentEnd,
        universeVersionID: snapshot.version_id || null
      });
    }
  }
  return jobs;
}

function runMonthlyPitStrategyBaselineAudit(options = {}) {
  const universe = options.monthlyUniverse;
  if (!Array.isArray(universe?.snapshots) || universe.snapshots.length < 1) {
    throw new Error("monthly PIT strategy audit requires universe.snapshots");
  }
  const strategies = options.strategyNames || getStrategyNames();
  const compareFn = options.compareFn || compareStrategiesFast;
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds || {}) };
  const jobs = buildMonthlyPitJobs(universe, options.startDate, options.endDate, options.limit);
  if (!jobs.length) throw new Error("monthly PIT strategy audit produced no active membership segments");
  const requestedSymbols = new Set(jobs.map((job) => job.symbol));
  const runsByStrategy = new Map(strategies.map((strategy) => [strategy, []]));
  const failures = [];
  const sources = new Set();

  for (const job of jobs) {
    try {
      const comparison = compareFn(job.symbol, job.startDate, job.endDate, strategies);
      if (comparison.data_source) sources.add(comparison.data_source);
      const byName = new Map((comparison.metrics || []).map((metric) => [metric.strategy, metric]));
      for (const strategy of strategies) {
        const metric = byName.get(strategy);
        if (!metric) {
          failures.push({ ...job, strategy, stage: "missing_metric", error: "comparison did not return strategy metric" });
          continue;
        }
        runsByStrategy.get(strategy).push({
          ...metric,
          symbol: metric.symbol || job.symbol,
          segment_start: job.startDate,
          segment_end: job.endDate,
          universe_version_id: job.universeVersionID
        });
      }
    } catch (error) {
      failures.push({ ...job, strategy: null, stage: "segment_compare", error: String(error?.message || error) });
    }
  }

  const integrity = {
    universe_mode: "monthly_point_in_time_membership_segments",
    point_in_time_history: universe.point_in_time === true,
    sealed_out_of_sample: options.sealedOutOfSample === true,
    current_snapshot_as_of: null,
    limitations: options.limitations || [
      "Each membership interval is simulated independently; no position is carried across a monthly boundary.",
      "This is a research baseline and cannot promote or route a strategy."
    ]
  };
  const strategySummaries = strategies.map((strategy) => summarizeStrategy(strategy, runsByStrategy.get(strategy), {
    requestedSymbols: requestedSymbols.size,
    failedSymbols: new Set(failures.filter((failure) => failure.strategy == null || failure.strategy === strategy).map((failure) => failure.symbol)).size,
    thresholds,
    integrity
  }));
  return {
    schema: "strategy_baseline_audit.v2",
    generated_at: new Date().toISOString(),
    simulation_only: true,
    boundary: "BACKTEST / RESEARCH ONLY — no strategy promotion, routing, paper order, or live order",
    period: { start_date: options.startDate, end_date: options.endDate },
    universe: {
      requested_symbol_count: requestedSymbols.size,
      membership_segment_count: jobs.length,
      snapshot_count: universe.snapshots.length,
      source: options.universeSource || null,
      integrity
    },
    execution: {
      fixed_strategy_baseline: true,
      dynamic_router_enabled: false,
      strategy_count: strategies.length,
      strategies,
      data_sources: [...sources],
      thresholds
    },
    failures,
    strategies: strategySummaries,
    conclusion: {
      winner_selected: false,
      promoted_strategies: [],
      router_changed: false,
      admission_decision_eligible: strategySummaries.some((item) => item.evidence_assessment.admission_decision_eligible),
      next_required_evidence: options.sealedOutOfSample === true
        ? ["fixed-strategy versus dynamic-router comparison under identical costs"]
        : ["new untouched sealed out-of-sample window", "fixed-strategy versus dynamic-router comparison under identical costs"]
    }
  };
}

function runStrategyBaselineAudit(options = {}) {
  const symbols = [...new Set((options.symbols || []).map((symbol) => String(symbol).trim()).filter(Boolean))];
  if (!symbols.length) throw new Error("strategy baseline audit requires at least one symbol");
  const strategies = options.strategyNames || getStrategyNames();
  const compareFn = options.compareFn || compareStrategiesFast;
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds || {}) };
  const integrity = {
    universe_mode: options.universeMode || "current_snapshot_replayed_historically",
    point_in_time_history: options.pointInTimeHistory === true,
    sealed_out_of_sample: options.sealedOutOfSample === true,
    current_snapshot_as_of: options.currentSnapshotAsOf || null,
    limitations: options.limitations || []
  };
  const runsByStrategy = new Map(strategies.map((strategy) => [strategy, []]));
  const failures = [];
  const sources = new Set();

  for (const symbol of symbols) {
    try {
      const comparison = compareFn(symbol, options.startDate, options.endDate, strategies);
      if (comparison.data_source) sources.add(comparison.data_source);
      const byName = new Map((comparison.metrics || []).map((metric) => [metric.strategy, metric]));
      for (const strategy of strategies) {
        const metric = byName.get(strategy);
        if (!metric) {
          failures.push({ symbol, strategy, stage: "missing_metric", error: "comparison did not return strategy metric" });
          continue;
        }
        runsByStrategy.get(strategy).push(metric);
      }
    } catch (error) {
      failures.push({ symbol, strategy: null, stage: "symbol_compare", error: String(error?.message || error) });
    }
  }

  const strategySummaries = strategies.map((strategy) => {
    const strategyFailures = failures.filter((failure) => failure.strategy == null || failure.strategy === strategy).length;
    return summarizeStrategy(strategy, runsByStrategy.get(strategy), {
      requestedSymbols: symbols.length,
      failedSymbols: strategyFailures,
      thresholds,
      integrity
    });
  });
  return {
    schema: "strategy_baseline_audit.v1",
    generated_at: new Date().toISOString(),
    simulation_only: true,
    boundary: "BACKTEST / RESEARCH ONLY — no strategy promotion, routing, paper order, or live order",
    period: { start_date: options.startDate, end_date: options.endDate },
    universe: {
      requested_symbol_count: symbols.length,
      symbols,
      source: options.universeSource || null,
      integrity
    },
    execution: {
      fixed_strategy_baseline: true,
      dynamic_router_enabled: false,
      strategy_count: strategies.length,
      strategies,
      data_sources: [...sources],
      thresholds
    },
    failures,
    strategies: strategySummaries,
    descriptive_order_by_median_return: strategySummaries
      .map((item) => ({ strategy: item.strategy, median_total_return_pct: item.total_return_pct.median }))
      .sort((a, b) => (b.median_total_return_pct ?? -Infinity) - (a.median_total_return_pct ?? -Infinity)),
    conclusion: {
      winner_selected: false,
      promoted_strategies: [],
      router_changed: false,
      admission_decision_eligible: strategySummaries.some((item) => item.evidence_assessment.admission_decision_eligible),
      next_required_evidence: [
        "historical point-in-time monthly universe snapshots",
        "sealed out-of-sample window",
        "fixed-strategy versus dynamic-router comparison under identical costs"
      ]
    }
  };
}

module.exports = {
  DEFAULT_THRESHOLDS,
  distribution,
  runStrategyBaselineAudit,
  runMonthlyPitStrategyBaselineAudit,
  buildMonthlyPitJobs
};
