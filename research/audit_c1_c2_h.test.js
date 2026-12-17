"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { resolvePaperFillContext, fillPolicyLabel } = require("../paper_fill_policy");
const { resolveFillMatching } = require("../fill_matching");
const { deriveSyncPositionT1 } = require("../a_share_limits");
const { validateHolding } = require("../position_manager");
const { readStateFile } = require("../paper_executor");
const {
  assertDevelopmentWindow,
  assertDatasetEndDate,
  resolveSealedHoldoutPolicy
} = require("./sealed_window");
const { applySettings, SETTINGS } = require("../scripts/run-monthly-pit-cross-sectional-development");
const { buildCrossSectionalDataset } = require("./cross_sectional_dataset");
const { qualifiesAgainstBaseline } = require("./cross_sectional_model_competition");
const { isStaticFundamentalsSeries } = require("./ml_feature_builder");
const { evaluateDevelopmentAbsoluteFloors } = require("./development_gate_floors");
const { calendarTodayYmd } = require("../data_provider");

test("C1 paper fill uses T+1 open, never same-bar close", () => {
  const bars = [
    { date: "2026-08-13", open: 10, close: 12 },
    { date: "2026-08-14", open: 12.5, close: 11 }
  ];
  const pending = resolvePaperFillContext(bars, "2026-08-14");
  assert.equal(pending.status, "pending");
  assert.equal(pending.fill_policy, fillPolicyLabel(resolveFillMatching()));
  const fillable = resolvePaperFillContext(bars, "2026-08-13");
  assert.equal(fillable.status, "fillable");
  assert.equal(fillable.reference_price, 12.5);
  assert.notEqual(fillable.reference_price, 11);
  assert.notEqual(fillable.reference_price, 12);
});

test("C2 applySettings rejects development_end into sealed holdout", () => {
  const original = {
    development_end: SETTINGS.development_end,
    sealed_outer_start: SETTINGS.sealed_outer_start
  };
  try {
    assert.throws(
      () => applySettings({ development_end: "2026-06-01", sealed_outer_start: "2026-04-20" }),
      /sealed firewall/
    );
    assert.equal(SETTINGS.development_end, original.development_end);
  } finally {
    applySettings(original);
  }
});

test("C2 dataset builder enforces sealed end_date in development mode", () => {
  assert.throws(
    () =>
      buildCrossSectionalDataset([], {
        end_date: "2026-06-01",
        research_mode: "development",
        enforce_sealed_holdout: true
      }),
    /sealed firewall/
  );
  const policy = resolveSealedHoldoutPolicy();
  assert.doesNotThrow(() =>
    assertDatasetEndDate("2026-04-10", {
      research_mode: "development",
      enforce_sealed_holdout: true,
      sealed_outer_start: policy.sealed_outer_start
    })
  );
  assert.doesNotThrow(() =>
    assertDevelopmentWindow(
      { development_end: "2026-07-24", sealed_outer_start: "2026-04-20" },
      { allow_sealed_access: true }
    )
  );
});

test("H1 sync-positions ignores caller available_to_sell_shares", () => {
  const today = calendarTodayYmd();
  const derived = deriveSyncPositionT1(1000, today, today);
  assert.equal(derived.availableToSellShares, 0);
  assert.equal(derived.sameDayLockedShares, 1000);
  const holding = validateHolding({
    symbol: "600519.SH",
    shares: 1000,
    avg_price: 10,
    last_buy_date: today,
    available_to_sell_shares: 1000
  });
  assert.equal(holding.availableToSellShares, 0);
  assert.equal(holding.sameDayLockedShares, 1000);
});

test("H2 session date uses local calendar not UTC ISO", () => {
  const local = calendarTodayYmd();
  const utc = new Date().toISOString().slice(0, 10);
  assert.match(local, /^\d{4}-\d{2}-\d{2}$/);
  const d = new Date();
  const expected = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  assert.equal(local, expected);
  if (local !== utc) {
    assert.notEqual(local, utc);
  }
});

test("H5/H6 executable excess is required to beat baseline when both exist", () => {
  const baseline = {
    mean_daily_rank_ic: 0.03,
    mean_top_excess_after_cost: 0.001,
    mean_executable_excess: 0.02
  };
  assert.equal(
    qualifiesAgainstBaseline(
      {
        valid_fold_count: 3,
        mean_daily_rank_ic: 0.04,
        mean_top_excess_after_cost: 0.002,
        worst_fold_rank_ic: 0,
        mean_executable_excess: 0.001
      },
      baseline
    ),
    false
  );
  const floors = evaluateDevelopmentAbsoluteFloors({
    valid_fold_count: 3,
    mean_daily_rank_ic: 0.04,
    median_fold_rank_ic: 0.03,
    worst_fold_rank_ic: 0,
    positive_fold_ratio: 0.7,
    mean_executable_excess: 0.01,
    positive_executable_excess_fold_ratio: 0.7
  });
  assert.equal(floors.passed, true);
});

test("H7 static fundamentals series is detected and rejected", () => {
  const series = Array.from({ length: 12 }, () => ({ pe: 18.2, pb: 2.1 }));
  assert.equal(isStaticFundamentalsSeries(series, 12), true);
  const varying = series.map((row, index) => ({ pe: 18.2 + index, pb: 2.1 + index * 0.1 }));
  assert.equal(isStaticFundamentalsSeries(varying, 12), false);
});

test("H9 corrupt paper state throws instead of resetting cash", () => {
  const filePath = path.join(os.tmpdir(), `paper-corrupt-${Date.now()}.json`);
  fs.writeFileSync(filePath, "{not-json", "utf8");
  assert.throws(() => readStateFile(filePath), /paper state corrupt/);
  const invalid = path.join(os.tmpdir(), `paper-invalid-${Date.now()}.json`);
  fs.writeFileSync(invalid, JSON.stringify({ cash: "10000", positions: {} }), "utf8");
  assert.throws(() => readStateFile(invalid), /invalid cash/);
});
