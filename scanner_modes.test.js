const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isTrustedMeta, scoreRowForMode, modeScoreValue } = require("./scanner_modes");

describe("scanner_modes value fallback", () => {
  it("does not trust Eastmoney-derived meta cache by default", () => {
    assert.equal(isTrustedMeta({ source: "eastmoney_direct_fallback", skipped: false }), false);
    assert.equal(isTrustedMeta({ source: "akshare_em", skipped: false }), false);
    assert.equal(isTrustedMeta({ source: "akshare_ths_financial_abstract", skipped: false }), true);
  });

  it("marks value fallback as degraded with confidence penalty", () => {
    const patch = scoreRowForMode(
      { final_score: 72 },
      { close: 10, high_20d: 10.2, volume_ratio: 1.8, recent_return_5d: 0.04 },
      "value",
      { skipped: true, reason: "fundamentals_unavailable" }
    );
    assert.equal(patch.value_fallback, true);
    assert.equal(patch.value_fallback_degraded, true);
    assert.equal(patch.value_fallback_confidence_penalty, 0.75);
    assert.match(patch.score_components.mode_reason, /degraded/);
  });

  it("modeScoreValue returns composite with missing_fields", () => {
    const result = modeScoreValue({
      pe: 14,
      pb: 2.1,
      roe: 12,
      revenue_growth: 0.06,
      net_profit_growth: 0.08,
      operating_cashflow_quality: 0.9,
      industry_relative: { available: true, pe_percentile: 0.55, pb_percentile: 0.5 }
    });
    assert.ok(result.score >= 0 && result.score <= 100);
    assert.ok(Array.isArray(result.value_score_components.missing_fields));
  });
});
