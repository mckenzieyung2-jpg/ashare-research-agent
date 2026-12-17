"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { runSklearn, summarizeFolds, qualifiesAgainstBaseline } = require("./cross_sectional_model_competition");

test("Ridge baseline trains on explicit date-split indices and returns standardized coefficients", () => {
  const rows = [];
  for (let day = 0; day < 12; day += 1) {
    for (let symbol = 0; symbol < 5; symbol += 1) {
      const value = symbol / 4;
      rows.push({ date: `2026-07-${String(day + 1).padStart(2, "0")}`, x_cs_rank: value, future_excess_rank_5d: value });
    }
  }
  const output = runSklearn({
    model: "ridge",
    rows,
    feature_names: ["x_cs_rank"],
    label_name: "future_excess_rank_5d",
    splits: {
      train: Array.from({ length: 40 }, (_, index) => index),
      validation: Array.from({ length: 10 }, (_, index) => index + 40),
      test: Array.from({ length: 10 }, (_, index) => index + 50)
    }
  });
  assert.equal(output.ok, true, output.detail || output.error);
  assert.equal(output.explainable_baseline, true);
  assert.equal(output.predictions.length, 10);
  assert.equal(output.coefficients[0].feature, "x_cs_rank");
});

test("challenger must beat the explainable baseline after costs, executable excess, and worst-fold floor", () => {
  const baseline = { mean_daily_rank_ic: 0.03, mean_top_excess_after_cost: 0.001, mean_executable_excess: 0.01 };
  assert.equal(qualifiesAgainstBaseline({ valid_fold_count: 3, mean_daily_rank_ic: 0.04, mean_top_excess_after_cost: 0.002, worst_fold_rank_ic: 0 }, baseline), true);
  assert.equal(qualifiesAgainstBaseline({ valid_fold_count: 3, mean_daily_rank_ic: 0.05, mean_top_excess_after_cost: 0, worst_fold_rank_ic: 0 }, baseline), false);
  assert.equal(
    qualifiesAgainstBaseline(
      {
        valid_fold_count: 3,
        mean_daily_rank_ic: 0.05,
        mean_top_excess_after_cost: 0.002,
        worst_fold_rank_ic: 0,
        mean_executable_excess: 0.001
      },
      baseline
    ),
    false
  );
});

test("fold summary carries Rank IC, spread, turnover, cost, and regime stability", () => {
  const summary = summarizeFolds([{
    ok: true,
    statistical: {
      mean_daily_rank_ic: 0.04,
      mean_long_short_return: 0.01,
      mean_top_excess_after_cost: 0.005,
      mean_top_turnover: 0.2,
      regime_stability: { bull: { mean_rank_ic: 0.03 } }
    },
    executable: { cumulative_excess_return: 0.02 }
  }]);
  assert.equal(summary.mean_daily_rank_ic, 0.04);
  assert.equal(summary.mean_top_bottom_spread, 0.01);
  assert.equal(summary.mean_turnover, 0.2);
  assert.equal(summary.regime_stability.bull.mean_rank_ic, 0.03);
});
