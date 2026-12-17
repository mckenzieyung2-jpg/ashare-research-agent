"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildFactorTearsheet, buildUnavailableFactorTearsheet, compactFactorTearsheet, crossSectionalOracleMetrics } = require("./factor_tearsheet");
const oracleFixture = require("./fixtures/factor_tearsheet_oracle.json");

describe("factor tearsheet", () => {
  it("emits chart-ready evidence without inventing cross-sectional strata", () => {
    const bars = Array.from({ length: 80 }, (_, index) => ({
      date: `2024-${String(Math.floor(index / 28) + 1).padStart(2, "0")}-${String((index % 28) + 1).padStart(2, "0")}`,
      close: 10 + index * 0.1
    }));
    const factorValues = bars.map((_, index) => index / 10);
    const sheet = buildFactorTearsheet({
      bars,
      factorValues,
      forwardHorizon: 5,
      factorStyle: "scanner",
      bundle: {
        factor_diagnostics: { ic: 0.1, rank_ic: 0.12 },
        decay: { horizons: [{ horizon: 1, rank_ic: 0.1 }, { horizon: 5, rank_ic: 0.04 }], decay_slope: -0.01, interpretation: "decaying_with_horizon" }
      },
      acceptance: { accepted: true, confidence_level: "medium" }
    });
    assert.equal(sheet.schema, "factor_tearsheet.v1");
    assert.equal(sheet.quantile_returns.rows.length, 5);
    assert.ok(sheet.information_coefficient.series.length > 0);
    assert.equal(sheet.decay.half_life_days, 5);
    assert.equal(sheet.stratification.industry.available, false);
    assert.equal(sheet.stratification.industry.reason, "cross_section_required");
    assert.equal(sheet.provenance.alphalens_runtime_dependency, false);
  });

  it("compact projection drops chart series but keeps gate and missing reasons", () => {
    const compact = compactFactorTearsheet(buildFactorTearsheet({
      bars: [{ date: "2024-01-01", close: 10 }], factorValues: [null], bundle: {},
      acceptance: { hard_reject: true, hard_rejection_reasons: ["insufficient_samples"] }
    }));
    assert.equal(compact.gate.hard_reject, true);
    assert.equal(compact.information_coefficient.availability.available, false);
    assert.equal(compact.information_coefficient.series, undefined);
  });

  it("represents an early stop as unavailable evidence instead of numeric zero", () => {
    const sheet = buildUnavailableFactorTearsheet("insufficient_bars", { bar_count: 10 });
    assert.equal(sheet.gate.hard_reject, true);
    assert.equal(sheet.coverage.bar_count, 10);
    assert.equal(sheet.information_coefficient.rank_ic, null);
    assert.equal(sheet.information_coefficient.availability.reason, "insufficient_bars");
  });
});

it("cross-sectional oracle fixture exposes daily Rank IC and raw quantile means", () => {
  const metrics = crossSectionalOracleMetrics(oracleFixture.rows, oracleFixture.quantile_count);
  assert.equal(metrics.daily_rank_ic.length, 4);
  assert.equal(metrics.mean_return_by_quantile.length, 5);
  assert.ok(metrics.mean_return_by_quantile.every((row) => Number.isFinite(row.mean_forward_return)));
});
