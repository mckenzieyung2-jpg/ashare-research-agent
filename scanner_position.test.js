const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { scoreRowForMode, modeScoreValue, getFundamentalsCacheConfig } = require("./scanner_modes");
const { decideAction } = require("./position_advisor");

describe("scanner_modes value hardening", () => {
  it("modeScoreValue uses multifactor components and missing_fields", () => {
    const result = modeScoreValue({
      pe: 12,
      pb: 1.8,
      roe: 14,
      revenue_growth: 0.08,
      net_profit_growth: 0.1,
      operating_cashflow_quality: 1.1,
      industry_relative: { available: true, pe_percentile: 0.7, pb_percentile: 0.6 }
    });
    assert.ok(result);
    assert.ok(result.score >= 0 && result.score <= 100);
    assert.ok(result.value_score_components.valuation_score != null);
    assert.ok(Array.isArray(result.value_score_components.missing_fields));
  });

  it("scoreRowForMode emits score_components", () => {
    const patch = scoreRowForMode(
      { final_score: 70 },
      { close: 10, high_20d: 10.1, volume_ratio: 2, recent_return_5d: 0.04 },
      "momentum"
    );
    assert.equal(patch.score_components.base_final_score, 70);
    assert.ok(patch.score_components.mode_reason);
    assert.equal(typeof patch.mode_score, "number");
  });

  it("fundamentals cache defaults to 6h / 24h", () => {
    const cfg = getFundamentalsCacheConfig();
    assert.equal(cfg.ttlMs, 6 * 3600000);
    assert.equal(cfg.symbolMetaTtlMs, 24 * 3600000);
  });
});

describe("position_advisor decision scoring", () => {
  it("decideAction maps high score to HOLD_OR_ADD_ON_PULLBACK", () => {
    const { action, decision_components } = decideAction({
      signal: { action: "BUY" },
      mtf: { action: "BUY" },
      sentiment: { sentiment_score: 0.4 },
      qualityScore: 85,
      alphaTags: [],
      marketRegime: { regime: "trending_up" }
    });
    assert.ok(decision_components.final_decision_score > 15);
    assert.ok(["HOLD_OR_ADD_ON_PULLBACK", "HOLD_WAIT_CONFIRM"].includes(action));
  });

  it("decideAction hard rule: SELL signal -> REDUCE_OR_EXIT", () => {
    const { action, decision_components } = decideAction({
      signal: { action: "SELL" },
      mtf: { action: "HOLD" },
      sentiment: { sentiment_score: 0.2 },
      qualityScore: 90,
      alphaTags: [],
      marketRegime: { regime: "trending_up" }
    });
    assert.equal(action, "REDUCE_OR_EXIT");
    assert.equal(decision_components.hard_rule, "sell_signal_priority");
  });

  it("decideAction hard rule: low data quality -> REDUCE_RISK", () => {
    const { action } = decideAction({
      signal: { action: "BUY" },
      mtf: { action: "BUY" },
      sentiment: { sentiment_score: 0.3 },
      qualityScore: 55,
      alphaTags: [],
      marketRegime: { regime: "trending_up" }
    });
    assert.equal(action, "REDUCE_RISK");
  });

  it("prefers decomposed MTF direction over the deprecated legacy action", () => {
    const { decision_components } = decideAction({
      signal: { action: "HOLD" },
      mtf: {
        action: "HOLD",
        market_signal: { signal_direction: 0.8 },
        execution_state: { entry_state: "SETUP", exit_state: "SAFE" }
      },
      sentiment: { sentiment_score: 0 },
      qualityScore: 90,
      alphaTags: [],
      marketRegime: { regime: "trending_up" }
    });
    assert.ok(decision_components.trend_score > 0);
  });

  it("treats a triggered MTF exit state as position risk even without legacy SELL", () => {
    const { action, decision_components } = decideAction({
      signal: { action: "HOLD" },
      mtf: {
        action: "HOLD",
        market_signal: { signal_direction: -0.4 },
        execution_state: { entry_state: "INVALID", exit_state: "TRIGGERED" }
      },
      sentiment: { sentiment_score: 0 },
      qualityScore: 90,
      alphaTags: [],
      marketRegime: { regime: "trending_up" }
    });
    assert.equal(action, "REDUCE_OR_EXIT");
    assert.equal(decision_components.hard_rule, "sell_signal_priority");
  });
});
