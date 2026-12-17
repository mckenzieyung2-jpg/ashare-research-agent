const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  validateHumanTrade,
  normalizeLegacyTrade,
  TIME_PRECISION
} = require("./human_ledger");
const { rebuildPositionsFromTrades, tradeDatesFromTrades } = require("./position_sellability");
const { computeAccountEquity, resolvePositionMarkPrice } = require("./account_equity");
const { checkRisk } = require("./risk_governor");
const { decideAction } = require("./position_advisor");
const { compareRecommendationRank, computeResearchPriorityScore } = require("./scan_ranking");
const { buildTieredRecommendations } = require("./scanner_tiers");
const { computePriorityScore, resolveQueueTier } = require("./research_queue");

describe("position collaboration chain", () => {
  it("legacy ledger date-only gets inferred_noon_utc and sorts", () => {
    const row = validateHumanTrade({
      symbol: "000027.SZ",
      action: "BUY",
      shares: 100,
      price: 10,
      date: "2026-05-01"
    });
    assert.equal(row.time_precision, TIME_PRECISION.INFERRED_NOON_UTC);
    assert.ok(row.executed_at.includes("2026-05-01"));
    const migrated = normalizeLegacyTrade({ symbol: "000027.SZ", action: "BUY", shares: 100, price: 10, date: "2026-05-02" });
    assert.equal(migrated.time_precision, TIME_PRECISION.INFERRED_NOON_UTC);
  });

  it("new ledger executed_at gets exact time_precision", () => {
    const row = validateHumanTrade({
      symbol: "000027.SZ",
      action: "BUY",
      shares: 100,
      price: 10,
      date: "2026-05-01",
      executed_at: "2026-05-01T03:15:00.000Z"
    });
    assert.equal(row.time_precision, TIME_PRECISION.EXACT);
    assert.equal(row.executed_at, "2026-05-01T03:15:00.000Z");
  });

  it("reconcile same-day BUY locks all shares", () => {
    const { positions } = rebuildPositionsFromTrades([
      { symbol: "000027.SZ", action: "BUY", shares: 100, price: 10, date: "2026-05-01", timestamp: 1 }
    ]);
    const p = positions["000027.SZ"];
    assert.equal(p.shares, 100);
    assert.equal(p.availableToSellShares, 0);
    assert.equal(p.sameDayLockedShares, 100);
  });

  it("reconcile next-day unlocks prior buy", () => {
    const { positions } = rebuildPositionsFromTrades([
      { symbol: "000027.SZ", action: "BUY", shares: 100, price: 10, date: "2026-05-01", timestamp: 1 },
      { symbol: "000027.SZ", action: "BUY", shares: 100, price: 11, date: "2026-05-02", timestamp: 2 }
    ]);
    const p = positions["000027.SZ"];
    assert.equal(p.shares, 200);
    assert.equal(p.availableToSellShares, 100);
    assert.equal(p.sameDayLockedShares, 100);
  });

  it("reconcile SELL over available emits warning and clamps", () => {
    const { positions, warnings } = rebuildPositionsFromTrades([
      { symbol: "000027.SZ", action: "BUY", shares: 100, price: 10, date: "2026-05-01", timestamp: 1 },
      { symbol: "000027.SZ", action: "SELL", shares: 100, price: 11, date: "2026-05-01", timestamp: 2 }
    ]);
    assert.equal(positions["000027.SZ"].shares, 100);
    assert.ok(warnings.some((w) => w.code === "sell_exceeds_available" || w.code === "sell_blocked_t1"));
  });

  it("tradeDates rebuilt from ledger timestamps", () => {
    const dates = tradeDatesFromTrades([
      { date: "2026-05-01", timestamp: 100, executed_at: "2026-05-01T09:30:00.000Z" },
      { date: "2026-05-02", timestamp: Date.parse("2026-05-02T12:00:00.000Z") }
    ]);
    assert.equal(dates[0], "2026-05-01T09:30:00.000Z");
    assert.ok(dates[1].includes("2026-05-02"));
  });

  it("risk MTM uses market price not cost", () => {
    const equity = computeAccountEquity(
      {
        cash: 50000,
        positions: {
          "000027.SZ": { shares: 100, avgPrice: 10, market_price: 15 }
        }
      },
      { skipLiveQuote: true }
    );
    assert.equal(equity.totalPositionValue, 1500);
    assert.equal(equity.equity, 51500);
    assert.equal(equity.equity_basis, "mark_to_market");
  });

  it("risk degraded falls back to avgPrice", () => {
    const mark = resolvePositionMarkPrice("000027.SZ", { shares: 100, avgPrice: 10 }, { skipLiveQuote: true });
    assert.equal(mark.price, 10);
    assert.equal(mark.degraded, true);
    const equity = computeAccountEquity(
      { cash: 100000, positions: { "000027.SZ": { shares: 100, avgPrice: 10 } } },
      { skipLiveQuote: true }
    );
    assert.ok(equity.mtm_degraded_symbols.includes("000027.SZ"));
    assert.equal(equity.equity_basis, "cost_fallback");
  });

  it("checkRisk BUY uses MTM equity in snapshot", () => {
    const result = checkRisk(
      { action: "BUY", symbol: "000027.SZ", shares: 100, price: 10, notional: 1000 },
      {
        cash: 50000,
        positions: { "000027.SZ": { shares: 100, avgPrice: 10, market_price: 20 } },
        tradeDates: []
      },
      "2026-05-10",
      { skipLiveQuote: true }
    );
    assert.equal(result.equity_snapshot.equity_basis, "mark_to_market");
    assert.ok(result.equity_snapshot.equity > 50000);
  });

  it("decideAction quality=55 with BUY signals does not REDUCE_RISK", () => {
    const { action, decision_components } = decideAction({
      signal: { action: "BUY" },
      mtf: { action: "BUY" },
      sentiment: { sentiment_score: 0.3 },
      qualityScore: 55,
      alphaTags: [],
      marketRegime: { regime: "trending_up" }
    });
    assert.notEqual(action, "REDUCE_RISK");
    assert.ok(["low_data_quality", "very_low_data_quality"].includes(decision_components.data_quality_flag));
    assert.ok(decision_components.confidence_penalty >= 15);
  });

  it("decideAction quality=55 with SELL -> REDUCE_OR_EXIT", () => {
    const { action } = decideAction({
      signal: { action: "SELL" },
      mtf: { action: "HOLD" },
      sentiment: { sentiment_score: 0.1 },
      qualityScore: 55,
      alphaTags: [],
      marketRegime: { regime: "trending_up" }
    });
    assert.equal(action, "REDUCE_OR_EXIT");
  });

  it("recommendation sort prefers high final over high attention extended", () => {
    const highAttentionLowFinal = {
      symbol: "600000.SH",
      name: "A",
      final_score: 40,
      attention_score: 95,
      candidate_stage: "confirmation",
      chase_risk_score: 20,
      chase_risk_level: "low",
      decision_tier: "strong_candidate",
      factor_acceptance: { accepted: true }
    };
    const lowAttentionHighFinal = {
      symbol: "600001.SH",
      name: "B",
      final_score: 78,
      attention_score: 30,
      candidate_stage: "confirmation",
      chase_risk_score: 20,
      chase_risk_level: "low",
      decision_tier: "strong_candidate",
      factor_acceptance: { accepted: true }
    };
    assert.ok(compareRecommendationRank(lowAttentionHighFinal, highAttentionLowFinal) < 0);
    const recs = buildTieredRecommendations([lowAttentionHighFinal, highAttentionLowFinal], [], [], 2);
    assert.equal(recs[0].symbol, "600001.SH");
  });

  it("research_queue high chase cannot get high tier", () => {
    const row = {
      symbol: "000027.SZ",
      name: "X",
      skipped: false,
      final_score: 80,
      research_quality_score: 70,
      risk_score: 70,
      validation_layer: "full_validation",
      candidate_stage: "confirmation",
      chase_risk_level: "high",
      chase_risk_score: 68,
      factor_acceptance: { accepted: true, hard_reject: false, soft_reject: false },
      data_quality: { score: 85 }
    };
    const priority = computePriorityScore(row);
    assert.ok(priority <= 45);
    assert.equal(resolveQueueTier(row, priority), null);
  });

  it("computeResearchPriorityScore caps extended chase rows", () => {
    const capped = computeResearchPriorityScore(
      {
        candidate_stage: "extended",
        chase_risk_level: "high",
        chase_risk_score: 70,
        attention_score: 90
      },
      () => 80
    );
    assert.ok(capped <= 45);
  });
});
