const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  computeEarlySignalScore,
  computeChaseRiskScore,
  resolveChaseRiskLevel,
  resolveCandidateStage,
  enrichRowSignalStages,
  buildStageCandidateLists,
  buildWhyNotBuyNow,
  resolveStageNextTool,
  resolveScanDisplaySignal,
  applyScanDisplaySemantics
} = require("./scanner_signal_stages");

describe("scanner_signal_stages", () => {
  const baseIndicators = {
    close: 10.5,
    ema20: 10,
    volume_ratio: 1.8,
    recent_return_5d: 0.06,
    volatility: 0.025,
    atr_pct: 0.03
  };

  it("early_signal_score rewards moderate volume surge without limit proximity", () => {
    const row = { volume_ratio: 1.9, tape_heat_score: 62, liquidity_weight: 1 };
    const early = computeEarlySignalScore(row, {
      indicators: baseIndicators,
      sectorHeat: 70,
      pctChg: 0.025,
      priceDistanceFromEma20: 0.02,
      nearLimitUp: false,
      limitUpLocked: false,
      limitPct: 0.1
    });
    assert.ok(early.early_signal_score >= 55);
    assert.ok(early.early_signal_score <= 100);
  });

  it("penalizes near limit-up in early_signal_score", () => {
    const row = { volume_ratio: 2.2, tape_heat_score: 80 };
    const far = computeEarlySignalScore(row, {
      indicators: baseIndicators,
      sectorHeat: 70,
      pctChg: 0.03,
      priceDistanceFromEma20: 0.02,
      nearLimitUp: false,
      limitUpLocked: false,
      limitPct: 0.1
    });
    const near = computeEarlySignalScore(row, {
      indicators: baseIndicators,
      sectorHeat: 70,
      pctChg: 0.095,
      priceDistanceFromEma20: 0.12,
      nearLimitUp: true,
      limitUpLocked: false,
      limitPct: 0.1
    });
    assert.ok(near.early_signal_score < far.early_signal_score);
  });

  it("chase_risk_level is limit_up_blocked when locked", () => {
    const chase = computeChaseRiskScore(
      { volume_ratio: 3, recent_return_5d: 0.2 },
      {
        indicators: baseIndicators,
        pctChg: 0.1,
        limitUpLocked: true,
        nearLimitUp: true,
        upperShadowRatio: 0.01
      }
    );
    assert.equal(resolveChaseRiskLevel(chase.chase_risk_score, { limitUpLocked: true }), "limit_up_blocked");
  });

  it("treats 8 percent intraday gain as high chase risk", () => {
    const chase = computeChaseRiskScore(
      { volume_ratio: 2.5, recent_return_5d: 0.12 },
      {
        indicators: baseIndicators,
        pctChg: 0.08,
        priceDistanceFromEma20: 0.09,
        limitUpLocked: false,
        nearLimitUp: false,
        upperShadowRatio: 0
      }
    );
    assert.ok(chase.chase_risk_score >= 60);
    assert.equal(resolveChaseRiskLevel(chase.chase_risk_score), "high");
    assert.ok(chase.chase_risk_drivers.includes("intraday_chase_high"));
  });

  it("classifies early_watch when early high and final moderate", () => {
    const stage = resolveCandidateStage({
      final_score: 52,
      early_signal_score: 72,
      chase_risk_score: 35,
      chase_risk_level: "low",
      research_quality_score: 50,
      risk_score: 60,
      data_quality_score: 70,
      liquidity_weight: 1
    });
    assert.equal(stage, "early_watch");
  });

  it("classifies extended when chase risk high", () => {
    const stage = resolveCandidateStage({
      final_score: 78,
      early_signal_score: 70,
      chase_risk_score: 75,
      chase_risk_level: "high",
      research_quality_score: 60,
      risk_score: 55,
      data_quality_score: 75,
      liquidity_weight: 1
    });
    assert.equal(stage, "extended");
  });

  it("limit up blocked uses wait_for_pullback next tool", () => {
    const row = {
      candidate_stage: "extended",
      chase_risk_level: "limit_up_blocked",
      chase_risk_score: 85,
      final_score: 80
    };
    assert.equal(resolveStageNextTool(row), "wait_for_pullback");
    assert.ok(buildWhyNotBuyNow(row).some((r) => /涨停|追/.test(r)));
  });

  it("buildStageCandidateLists partitions by stage", () => {
    const rows = [
      { symbol: "A", skipped: false, candidate_stage: "confirmation", final_score: 80, early_signal_score: 50, chase_risk_score: 30 },
      { symbol: "B", skipped: false, candidate_stage: "early_watch", final_score: 50, early_signal_score: 78, chase_risk_score: 35 },
      { symbol: "C", skipped: false, candidate_stage: "extended", final_score: 75, early_signal_score: 70, chase_risk_score: 72 }
    ];
    const lists = buildStageCandidateLists(rows, { limit: 5 });
    assert.equal(lists.confirmation_candidates[0].symbol, "A");
    assert.equal(lists.early_watch_candidates[0].symbol, "B");
    assert.equal(lists.extended_candidates[0].symbol, "C");
  });

  it("enrichRowSignalStages marks rejected skipped rows", () => {
    const out = enrichRowSignalStages({ symbol: "X", skipped: true, reason: "bad" });
    assert.equal(out.candidate_stage, "rejected");
    assert.equal(out.early_signal_score, null);
  });

  it("confirmation requires low chase risk", () => {
    const stage = resolveCandidateStage({
      final_score: 68,
      early_signal_score: 55,
      chase_risk_score: 48,
      chase_risk_level: "medium",
      research_quality_score: 60,
      risk_score: 65,
      data_quality_score: 75,
      liquidity_weight: 1
    });
    assert.equal(stage, "extended");
  });

  it("resolveScanDisplaySignal downgrades BUY on high chase", () => {
    const row = applyScanDisplaySemantics({
      signal: "BUY",
      candidate_stage: "extended",
      chase_risk_level: "high",
      chase_risk_score: 72,
      final_score: 80
    });
    assert.equal(row.signal, "WATCH");
    assert.equal(row.signal_raw, "BUY");
  });
});
