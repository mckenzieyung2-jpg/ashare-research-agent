const test = require("node:test");
const assert = require("node:assert/strict");
const {
  defaultParameterGrid,
  scoreBacktest,
  evaluateCandidateFeasibility,
  optimizeParameters
} = require("./parameter_optimizer");
const { buildCliArgs, parseCommandJsonOutput } = require("./openclaw_wrapper");

function syntheticBars(n = 260) {
  const rows = [];
  let price = 10;
  const start = Date.UTC(2024, 0, 1);
  for (let i = 0; i < n; i += 1) {
    price *= 1 + (i % 17 === 0 ? -0.012 : 0.0015);
    const date = new Date(start + i * 86400000).toISOString().slice(0, 10);
    rows.push({ date, open: price * 0.998, high: price * 1.01, low: price * 0.99, close: price, volume: 1000000 + (i % 9) * 80000 });
  }
  return rows;
}

/** Quiet trending series that rarely crosses multi_factor thresholds. */
function quietBars(n = 260) {
  const rows = [];
  let price = 10;
  const start = Date.UTC(2024, 0, 1);
  for (let i = 0; i < n; i += 1) {
    price *= 1.0002;
    const date = new Date(start + i * 86400000).toISOString().slice(0, 10);
    rows.push({
      date,
      open: price,
      high: price * 1.001,
      low: price * 0.999,
      close: price,
      volume: 500000
    });
  }
  return rows;
}

test("optimizer selects on train, applies embargo, and freezes parameters on OOS test", () => {
  const bars = syntheticBars();
  const result = optimizeParameters({
    symbol: "000783.SZ",
    startDate: bars[0].date,
    endDate: bars[bars.length - 1].date,
    strategy: "multi_factor",
    trainDays: 100,
    testDays: 30,
    stepDays: 30,
    embargoDays: 5,
    preloaded: { bars, source: "synthetic" }
  });
  assert.equal(result.walk_forward.genuine_oos_parameter_refit, true);
  assert.ok(result.walk_forward.segments.length >= 3);
  assert.equal(result.purged_cv.embargo_days, 5);
  assert.equal(result.purged_cv.validation_scheme, "purged_walk_forward");
  assert.ok(result.purged_cv.purge_days >= result.purged_cv.label_forward_horizon_days);
  assert.equal(result.parameter_search.outer_holdout_excluded_from_selection, true);
  assert.equal(result.walk_forward.outer_holdout.role, "sealed_outer_holdout");
  assert.ok(result.walk_forward.segments.at(-1).test_end < result.walk_forward.outer_holdout.start);
  assert.ok("enough_inner_oos_trades" in result.promotion_recommendation_detail.checks);
  assert.ok("enough_outer_holdout_trades" in result.promotion_recommendation_detail.checks);
  assert.equal(
    result.promotion_recommendation_detail.thresholds.minimum_oos_trades,
    result.promotion_recommendation_detail.thresholds.minimum_inner_oos_trades
  );
  assert.notEqual(
    result.promotion_recommendation_detail.thresholds.minimum_inner_oos_trades,
    result.promotion_recommendation_detail.thresholds.minimum_outer_holdout_trades
  );
  for (const fold of result.walk_forward.segments) {
    assert.ok(fold.train_end < fold.test_start);
    assert.equal(fold.leakage_check.embargo_separate_from_purge, true);
    assert.ok(fold.purge_days >= fold.max_label_forward_horizon);
  }
  if (result.selected_candidate) {
    assert.equal(result.selected_candidate.status, "experimental");
    assert.match(result.selected_candidate.parameter_hash, /^[a-f0-9]{64}$/);
    assert.equal(result.parameter_search.selected_by, "aggregated_inner_walk_forward_score_among_feasible");
  }
});

test("purge aligns to the maximum label horizon and remains separate from embargo", () => {
  const bars = syntheticBars();
  const result = optimizeParameters({
    symbol: "000783.SZ", startDate: bars[0].date, endDate: bars[bars.length - 1].date,
    strategy: "multi_factor", trainDays: 100, testDays: 30, stepDays: 30,
    purgeDays: 2, maxLabelForwardHorizon: 7, embargoDays: 3,
    preloaded: { bars, source: "synthetic" }
  });
  assert.equal(result.purged_cv.purge_days, 7);
  assert.equal(result.purged_cv.embargo_days, 3);
  assert.equal(result.purged_cv.label_forward_horizon_days, 7);
});

test("parameter grid can structurally search strategy weights", () => {
  const grid = defaultParameterGrid("multi_factor", {
    buy_threshold: [65], sell_threshold: [35],
    weights: { trend: [0.3, 0.4], momentum: [0.3], volatility: [0.1], volume: [0.2, 0.3] }
  });
  assert.equal(grid.length, 2);
  assert.ok(grid.some((row) => row.weights.trend === 0.4));
  assert.ok(grid.every((row) => Math.abs(Object.values(row.weights).reduce((a, b) => a + b, 0) - 1) < 0.0001));
});

test("scoreBacktest hard-rejects sparse train windows instead of soft-penalizing", () => {
  const sparse = scoreBacktest({ trade_count: 1, sharpe_ratio: 5, total_return_pct: 80, max_drawdown_pct: 1 });
  assert.equal(sparse.feasible, false);
  assert.equal(sparse.score, Number.NEGATIVE_INFINITY);
  const active = scoreBacktest({ trade_count: 5, sharpe_ratio: 0.5, total_return_pct: 4, max_drawdown_pct: 5 });
  assert.equal(active.feasible, true);
  assert.ok(Number.isFinite(active.score));
});

test("feasibility rejects sparse high-return candidates during ranking", () => {
  const bars = syntheticBars(320);
  const sparseChampion = { buy_threshold: 95, sell_threshold: 5, weights: { trend: 0.35, momentum: 0.3, volatility: 0.15, volume: 0.2 } };
  const denser = { buy_threshold: 55, sell_threshold: 45, weights: { trend: 0.35, momentum: 0.3, volatility: 0.15, volume: 0.2 } };
  const result = optimizeParameters({
    symbol: "600000.SH",
    startDate: bars[0].date,
    endDate: bars[bars.length - 1].date,
    strategy: "multi_factor",
    trainDays: 100,
    testDays: 30,
    stepDays: 30,
    embargoDays: 2,
    minimumInnerOosTrades: 8,
    minimumTradesPerFold: 2,
    minimumActiveFoldRatio: 0.5,
    minimumOuterHoldoutTrades: 2,
    candidates: [sparseChampion, denser],
    persistCandidate: false,
    preloaded: { bars, source: "synthetic" }
  });
  const ranking = result.parameter_search.ranking;
  assert.ok(ranking.length === 2);
  for (const row of ranking) {
    assert.ok(row.feasibility);
    assert.equal(typeof row.feasibility.feasible, "boolean");
    assert.ok(Array.isArray(row.feasibility.failed_checks));
    if (row.feasibility.feasible) {
      assert.ok(Number.isFinite(row.oos_score));
    } else {
      assert.equal(row.oos_score, null);
    }
  }
  if (result.selected_candidate) {
    assert.deepEqual(result.selected_candidate.parameters, ranking.find((r) => r.feasibility.feasible).parameters);
    assert.notEqual(result.promotion_recommendation, "no_feasible_candidate");
  }
});

test("all infeasible candidates return no_feasible_candidate without inventing a champion", () => {
  const bars = quietBars(280);
  const result = optimizeParameters({
    symbol: "600001.SH",
    startDate: bars[0].date,
    endDate: bars[bars.length - 1].date,
    strategy: "multi_factor",
    trainDays: 100,
    testDays: 30,
    stepDays: 30,
    minimumInnerOosTrades: 50,
    minimumTradesPerFold: 10,
    minimumActiveFoldRatio: 0.9,
    minimumOuterHoldoutTrades: 10,
    candidates: [
      { buy_threshold: 99, sell_threshold: 1, weights: { trend: 0.35, momentum: 0.3, volatility: 0.15, volume: 0.2 } },
      { buy_threshold: 98, sell_threshold: 2, weights: { trend: 0.35, momentum: 0.3, volatility: 0.15, volume: 0.2 } }
    ],
    persistCandidate: false,
    preloaded: { bars, source: "synthetic" }
  });
  assert.equal(result.parameter_search.no_feasible_candidate, true);
  assert.equal(result.promotion_recommendation, "no_feasible_candidate");
  assert.equal(result.selected_candidate, null);
  assert.equal(result.walk_forward.outer_holdout.touched_once, false);
  assert.equal(result.walk_forward.outer_holdout.skipped_reason, "no_feasible_candidate");
  assert.equal(result.promotion_recommendation_detail.checks.feasible_candidate_exists, false);
  assert.ok(result.parameter_search.reasons.length >= 1);
});

test("outer holdout does not change the selected candidate", () => {
  const bars = syntheticBars(300);
  const candidates = defaultParameterGrid("multi_factor", {
    buy_threshold: [60, 65],
    sell_threshold: [30, 35]
  });
  const result = optimizeParameters({
    symbol: "000001.SZ",
    startDate: bars[0].date,
    endDate: bars[bars.length - 1].date,
    strategy: "multi_factor",
    trainDays: 100,
    testDays: 30,
    stepDays: 30,
    candidates,
    persistCandidate: false,
    preloaded: { bars, source: "synthetic" }
  });
  if (!result.selected_candidate) {
    assert.equal(result.promotion_recommendation, "no_feasible_candidate");
    return;
  }
  const selectedHash = result.selected_candidate.parameter_hash;
  const topFeasible = result.parameter_search.ranking.find((row) => row.feasibility.feasible);
  assert.equal(selectedHash, topFeasible.parameter_hash);
  assert.equal(result.walk_forward.outer_holdout.touched_once, true);
  // Outer metrics exist but ranking already finalized before outer touch.
  assert.ok(result.walk_forward.outer_holdout.metrics);
});

test("evaluateCandidateFeasibility separates active-fold coverage from total trades", () => {
  const thresholds = {
    minimum_folds: 3,
    minimum_inner_oos_trades: 10,
    minimum_trades_per_fold: 3,
    minimum_active_fold_ratio: 0.7
  };
  const sparse = evaluateCandidateFeasibility({
    folds: [
      { trade_count: 12, closed_round_trips: 4, total_return_pct: 5, sharpe_ratio: 1, max_drawdown_pct: 2 },
      { trade_count: 0, closed_round_trips: 0, total_return_pct: 8, sharpe_ratio: 2, max_drawdown_pct: 1 },
      { trade_count: 0, closed_round_trips: 0, total_return_pct: 9, sharpe_ratio: 3, max_drawdown_pct: 1 }
    ]
  }, thresholds);
  assert.equal(sparse.feasible, false);
  assert.ok(sparse.failed_checks.some((c) => c.startsWith("active_fold_ratio_below_minimum")));

  const dense = evaluateCandidateFeasibility({
    folds: [
      { trade_count: 5, closed_round_trips: 2, total_return_pct: 1, sharpe_ratio: 0.2, max_drawdown_pct: 3 },
      { trade_count: 4, closed_round_trips: 2, total_return_pct: 1, sharpe_ratio: 0.1, max_drawdown_pct: 3 },
      { trade_count: 4, closed_round_trips: 1, total_return_pct: 0.5, sharpe_ratio: 0.05, max_drawdown_pct: 4 }
    ]
  }, thresholds);
  assert.equal(dense.feasible, true);
  assert.equal(dense.total_oos_trades, 13);
});

test("promotion recommendation stays consistent with feasibility", () => {
  const bars = syntheticBars();
  const result = optimizeParameters({
    symbol: "000783.SZ",
    startDate: bars[0].date,
    endDate: bars[bars.length - 1].date,
    strategy: "multi_factor",
    trainDays: 100,
    testDays: 30,
    stepDays: 30,
    persistCandidate: false,
    preloaded: { bars, source: "synthetic" }
  });
  if (result.promotion_recommendation === "no_feasible_candidate") {
    assert.equal(result.selected_candidate, null);
    assert.equal(result.promotion_recommendation_detail.eligible, false);
  } else if (result.promotion_recommendation === "eligible_for_human_review_to_validated") {
    assert.ok(result.selected_candidate);
    assert.equal(result.selected_candidate.validation.feasibility.feasible, true);
    assert.equal(result.promotion_recommendation_detail.eligible, true);
  } else {
    assert.equal(result.promotion_recommendation, "keep_experimental");
    assert.ok(result.selected_candidate);
    assert.equal(result.selected_candidate.validation.feasibility.feasible, true);
    assert.equal(result.promotion_recommendation_detail.eligible, false);
  }
});

test("wrapper parses banner-prefixed optimizer JSON into a structured result", () => {
  const payload = { selected_candidate: { status: "experimental", parameter_hash: "a".repeat(64) }, segments: Array.from({ length: 200 }, (_, i) => ({ fold: i })) };
  const parsed = parseCommandJsonOutput(`BACKTEST / RESEARCH ONLY\n${JSON.stringify(payload)}`);
  assert.equal(parsed.selected_candidate.status, "experimental");
  assert.equal(parsed.segments.length, 200);
});

test("wrapper ignores warning objects before the final optimizer payload", () => {
  const payload = { selected_candidate: { status: "experimental", parameter_hash: "b".repeat(64) } };
  const stdout = [
    'provider warning {"source":"fallback"}',
    '{"diagnostic":true}',
    JSON.stringify(payload, null, 2)
  ].join("\n");
  assert.deepEqual(parseCommandJsonOutput(stdout), payload);
});

test("wrapper transmits governed price semantics and nested holdout options", () => {
  const args = buildCliArgs("parameter_optimize", {
    symbol: "600601.SH", start_date: "2024-01-01", end_date: "2026-07-20",
    strategy: "multi_factor", price_semantics: "adjusted", outer_holdout_days: 60,
    minimum_oos_trades: 20, minimum_inner_oos_trades: 24, minimum_outer_holdout_trades: 6
  });
  const options = JSON.parse(args[5]);
  assert.equal(options.priceSemantics, "adjusted");
  assert.equal(options.outerHoldoutDays, 60);
  assert.equal(options.minimumOosTrades, 20);
  assert.equal(options.minimumInnerOosTrades, 24);
  assert.equal(options.minimumOuterHoldoutTrades, 6);
  assert.equal(options.persistCandidate, true);
});
