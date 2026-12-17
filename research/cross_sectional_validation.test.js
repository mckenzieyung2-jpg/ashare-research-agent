const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildPurgedDateFolds,
  evaluateCrossSectionalPredictions,
  evaluateExecutableRebalancePortfolio
} = require("./cross_sectional_validation");

test("date folds keep every same-date row together and purge by forward horizon", () => {
  const rows = [];
  for (let day = 1; day <= 180; day += 1) {
    const date = `2025-${String(Math.floor((day - 1) / 28) + 1).padStart(2, "0")}-${String(((day - 1) % 28) + 1).padStart(2, "0")}`;
    for (const symbol of ["600001.SH", "600002.SH"]) rows.push({ date, symbol });
  }
  const folds = buildPurgedDateFolds(rows, {
    min_train_dates: 140,
    validation_dates: 10,
    test_dates: 10,
    purge_dates: 2,
    forward_horizon: 5
  });
  assert.ok(folds.length > 0);
  const fold = folds[0];
  assert.equal(fold.purge_dates, 5);
  assert.equal(new Set(fold.test.map((index) => rows[index].date)).size, 10);
  assert.equal(fold.train_dates.at(-1) < fold.validation_dates[0], true);
  assert.equal(fold.validation_dates.at(-1) < fold.test_dates[0], true);
});

test("executable portfolio uses T+1 open, 100-share lots, and non-overlapping rebalances", () => {
  const rows = [];
  const predictions = [];
  const testIndices = [];
  const barsBySymbol = {};
  const dates = Array.from({ length: 12 }, (_, index) => `2026-07-${String(index + 1).padStart(2, "0")}`);
  for (let symbolIndex = 1; symbolIndex <= 5; symbolIndex += 1) {
    const symbol = `6000${String(symbolIndex).padStart(2, "0")}.SH`;
    barsBySymbol[symbol] = dates.map((date, index) => ({
      date,
      open: 10 + symbolIndex + index * 0.1,
      high: 10.2 + symbolIndex + index * 0.1,
      low: 9.8 + symbolIndex + index * 0.1,
      close: 10 + symbolIndex + index * 0.1,
      volume: 1_000_000,
      amount: 100_000_000
    }));
  }
  for (const date of dates.slice(0, 11)) {
    for (let symbolIndex = 1; symbolIndex <= 5; symbolIndex += 1) {
      testIndices.push(rows.length);
      rows.push({ date, symbol: `6000${String(symbolIndex).padStart(2, "0")}.SH` });
      predictions.push(symbolIndex);
    }
  }
  const result = evaluateExecutableRebalancePortfolio(rows, testIndices, predictions, barsBySymbol, {
    rebalance_every_dates: 5,
    top_n: 2,
    initial_capital: 1_000_000
  });
  assert.equal(result.t1_respected, true);
  assert.equal(result.period_count, 2);
  assert.ok(result.periods[0].executions.every((trade) => trade.entry_date > trade.signal_date));
  assert.ok(result.periods[0].executions.every((trade) => trade.shares % 100 === 0));
  assert.ok(Number.isFinite(result.cumulative_return));
});

test("cross-sectional metrics reward correct daily ranking and expose turnover costs", () => {
  const rows = [];
  const predictions = [];
  const testIndices = [];
  for (let day = 1; day <= 3; day += 1) {
    for (let symbol = 1; symbol <= 10; symbol += 1) {
      testIndices.push(rows.length);
      rows.push({
        date: `2026-07-0${day}`,
        symbol: `6000${String(symbol).padStart(2, "0")}.SH`,
        regime: day === 1 ? "bull" : "sideways",
        future_excess_return_5d: symbol / 1000
      });
      predictions.push(symbol);
    }
  }
  const metrics = evaluateCrossSectionalPredictions(rows, testIndices, predictions, {
    top_fraction: 0.2,
    one_way_cost_bps: 15
  });
  assert.equal(metrics.mean_daily_rank_ic, 1);
  assert.ok(metrics.mean_top_excess_return > 0);
  assert.ok(metrics.mean_top_excess_after_cost < metrics.mean_top_excess_return);
  assert.ok(metrics.mean_top_turnover > 0);
  assert.equal(metrics.regime_stability.bull.date_count, 1);
  assert.equal(metrics.regime_stability.sideways.date_count, 2);
});
