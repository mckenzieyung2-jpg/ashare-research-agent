const test = require("node:test");
const assert = require("node:assert/strict");
const { buildCrossSectionalDataset } = require("./cross_sectional_dataset");

function matrix(symbol, returns, featureValues, industry = null) {
  return {
    symbol,
    industry,
    matrix: {
      training_feature_names: ["momentum_20"],
      rows: returns.map((value, index) => ({
        date: `2026-07-${String(index + 1).padStart(2, "0")}`,
        momentum_20: featureValues[index],
        future_return_5d: value
      }))
    }
  };
}

test("builds same-date excess-return labels and cross-sectional feature ranks", () => {
  const dataset = buildCrossSectionalDataset(
    [
      matrix("600001.SH", [0.01, 0.03], [1, 3]),
      matrix("600002.SH", [0.02, 0.01], [2, 2]),
      matrix("600003.SH", [0.03, -0.01], [3, 1])
    ],
    { minimum_cross_section: 3 }
  );
  assert.equal(dataset.usable, true);
  assert.equal(dataset.row_count, 6);
  const firstDate = dataset.rows.filter((row) => row.date === "2026-07-01");
  assert.deepEqual(firstDate.map((row) => Number(row.future_excess_return_5d.toFixed(4))), [-0.01, 0, 0.01]);
  assert.deepEqual(firstDate.map((row) => row.momentum_20_cs_rank), [0, 0.5, 1]);
  assert.equal(dataset.classification_label_name, "future_top_quantile_5d");
  assert.ok(dataset.rows.every((row) => row.future_top_quantile_5d === 0 || row.future_top_quantile_5d === 1));
  assert.ok(dataset.rows.every((row) => typeof row.regime === "string"));
});

test("skips dates whose cross-section is too small", () => {
  const dataset = buildCrossSectionalDataset(
    [matrix("600001.SH", [0.01], [1]), matrix("600002.SH", [0.02], [2])],
    { minimum_cross_section: 3 }
  );
  assert.equal(dataset.usable, false);
  assert.equal(dataset.row_count, 0);
  assert.equal(dataset.skipped_dates[0].reason, "insufficient_cross_section");
});

test("industry-neutral labels use the same-date industry median", () => {
  const dataset = buildCrossSectionalDataset(
    [
      matrix("600001.SH", [0.01], [1], "银行"),
      matrix("600002.SH", [0.03], [2], "银行"),
      matrix("600003.SH", [0.10], [3], "科技"),
      matrix("600004.SH", [0.14], [4], "科技")
    ],
    { minimum_cross_section: 4, industry_neutral: true }
  );
  assert.deepEqual(dataset.rows.map((row) => Number(row.future_excess_return_5d.toFixed(4))), [
    -0.01,
    0.01,
    -0.02,
    0.02
  ]);
  assert.equal(dataset.benchmark, "same_date_industry_median");
});

test("keeps pre-anchor bars out of training rows while allowing upstream warmup", () => {
  const dataset = buildCrossSectionalDataset(
    [
      matrix("600001.SH", [0.01, 0.02], [1, 2]),
      matrix("600002.SH", [0.02, 0.03], [2, 3]),
      matrix("600003.SH", [0.03, 0.04], [3, 4])
    ],
    { minimum_cross_section: 3, start_date: "2026-07-02" }
  );
  assert.equal(dataset.date_count, 1);
  assert.ok(dataset.rows.every((row) => row.date === "2026-07-02"));
  assert.equal(dataset.training_start_date, "2026-07-02");
});

test("uses only the point-in-time members effective on each row date", () => {
  const dataset = buildCrossSectionalDataset(
    [
      matrix("600001.SH", [0.01, 0.02], [1, 2]),
      matrix("600002.SH", [0.02, 0.03], [2, 3]),
      matrix("600003.SH", [0.03, 0.04], [3, 4])
    ],
    {
      minimum_cross_section: 2,
      universe_snapshots: [
        {
          effective_from: "2026-07-01",
          members: [{ symbol: "600001.SH" }, { symbol: "600002.SH" }]
        },
        {
          effective_from: "2026-07-02",
          members: [{ symbol: "600002.SH" }, { symbol: "600003.SH" }]
        }
      ]
    }
  );
  assert.deepEqual(
    dataset.rows.filter((row) => row.date === "2026-07-01").map((row) => row.symbol),
    ["600001.SH", "600002.SH"]
  );
  assert.deepEqual(
    dataset.rows.filter((row) => row.date === "2026-07-02").map((row) => row.symbol),
    ["600002.SH", "600003.SH"]
  );
});

test("resolves industry separately for each historical date", () => {
  const dataset = buildCrossSectionalDataset(
    [
      matrix("600001.SH", [0.01, 0.02], [1, 2], "CURRENT"),
      matrix("600002.SH", [0.03, 0.04], [2, 3], "CURRENT")
    ],
    {
      minimum_cross_section: 2,
      industry_neutral: true,
      industry_resolver: (symbol, date) =>
        symbol === "600001.SH" && date === "2026-07-01" ? "HISTORICAL_A" : "HISTORICAL_B"
    }
  );
  assert.equal(dataset.rows.find((row) => row.symbol === "600001.SH" && row.date === "2026-07-01").industry, "HISTORICAL_A");
  assert.ok(dataset.rows.every((row) => row.industry !== "CURRENT"));
});
