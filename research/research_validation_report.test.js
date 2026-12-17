const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildResearchValidationReport, auditFactorLeakage } = require("./research_validation_report");

function makeBars(n) {
  return Array.from({ length: n }, (_, i) => ({
    date: `2025-03-${String((i % 28) + 1).padStart(2, "0")}`,
    open: 10,
    high: 11,
    low: 9,
    close: 10 + Math.sin(i / 5) * 0.5 + i * 0.01,
    volume: 1000000 + i * 100
  }));
}

describe("research_validation_report", () => {
  it("auditFactorLeakage reports warmup", () => {
    const bars = makeBars(80);
    const factors = bars.map((_, i) => (i < 24 ? null : i * 0.001));
    const audit = auditFactorLeakage(bars, factors);
    assert.ok(audit.causal_alignment);
    assert.equal(typeof audit.warmup_null_bars, "number");
  });

  it("buildResearchValidationReport includes quality score and sections", () => {
    const bars = makeBars(100);
    const report = buildResearchValidationReport({ symbol: "600519.SH", bars, factor_style: "momentum20" });
    assert.equal(report.banner, "BACKTEST / RESEARCH ONLY");
    assert.ok(report.research_quality_score >= 0 && report.research_quality_score <= 100);
    assert.ok(report.factor_lineage);
    assert.ok(report.sample_adequacy);
    assert.ok(report.factor_acceptance);
    assert.ok(report.constraints.no_real_trading);
  });
});
