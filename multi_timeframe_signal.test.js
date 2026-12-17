const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  getPivotSwingLow,
  classifyDailyTrend,
  classifyEmaDistanceAtr,
  buildReboundAssessment,
  buildBreakoutAssessment,
  buildExtensionRisk,
  buildEntryState,
  resolveEntryType,
  resolveExitSignal,
  resolveExitState,
  resolveAction,
  buildConfidenceComponents
} = require("./multi_timeframe_signal");

describe("multi_timeframe_signal helpers", () => {
  it("getPivotSwingLow finds most recent local minimum", () => {
    const bars = [
      { low: 10 }, { low: 9 }, { low: 8 }, { low: 9 }, { low: 10 },
      { low: 11 }, { low: 10 }, { low: 9 }, { low: 10 }, { low: 11 }
    ];
    const pivot = getPivotSwingLow(bars, 2, 2);
    assert.equal(pivot, 9);
  });

  it("classifyDailyTrend strong_uptrend", () => {
    const out = classifyDailyTrend({
      ema5: 12,
      ema20: 11,
      ema60: 10,
      close: 12.5,
      macdHist: 0.05
    });
    assert.equal(out.daily_trend, "strong_uptrend");
    assert.equal(out.dailyTrendUp, true);
  });

  it("classifyDailyTrend downtrend when close below EMA20", () => {
    const out = classifyDailyTrend({
      ema5: 9,
      ema20: 10,
      ema60: 10.5,
      close: 9.5,
      macdHist: -0.01
    });
    assert.equal(out.daily_trend, "downtrend");
  });

  it("resolveEntryType breakout vs pullback", () => {
    const breakout = resolveEntryType({
      daily_trend: "strong_uptrend",
      pulledBackNearEma20: false,
      bullishHourlyRebound: true,
      breakoutAboveHigh: true,
      volumeRatio60m: 1.5,
      latestHour: { open: 10, close: 11 }
    });
    assert.equal(breakout, "breakout_entry");

    const pullback = resolveEntryType({
      daily_trend: "weak_uptrend",
      pulledBackNearEma20: true,
      bullishHourlyRebound: true,
      breakoutAboveHigh: false,
      volumeRatio60m: 1.0,
      latestHour: { open: 10, close: 10.5 }
    });
    assert.equal(pullback, "pullback_entry");
  });

  it("normalizes EMA20 distance by ATR instead of a fixed percent gate", () => {
    assert.equal(classifyEmaDistanceAtr(0.4), "near");
    assert.equal(classifyEmaDistanceAtr(0.8), "acceptable");
    assert.equal(classifyEmaDistanceAtr(1.2), "extended");
    assert.equal(classifyEmaDistanceAtr(1.8), "chase_risk");
    assert.equal(classifyEmaDistanceAtr(-0.8), "below_support");
  });

  it("requires support, structure and closing strength for rebound confirmation", () => {
    const weakGreenBar = buildReboundAssessment({
      latestHour: { open: 10, high: 10.5, low: 10.2, close: 10.3, volume: 100 },
      prevHour: { close: 10.25 },
      hourlyEma20: 10,
      atr60m: 0.4,
      volumeRatio60m: 0.8
    });
    assert.equal(weakGreenBar.confirmed, false);

    const confirmed = buildReboundAssessment({
      latestHour: { open: 10, high: 10.6, low: 9.9, close: 10.5, volume: 140 },
      prevHour: { close: 10.1 },
      hourlyEma20: 10,
      atr60m: 0.5,
      volumeRatio60m: 1.2
    });
    assert.equal(confirmed.confirmed, true);
    assert.ok(confirmed.score >= 70);
    assert.equal(confirmed.strong_close, true);
  });

  it("breakout entry needs meaningful ATR margin, volume, strong close and no chase veto", () => {
    const confirmed = buildBreakoutAssessment({
      daily_trend: "strong_uptrend",
      latestHour: { open: 10.9, high: 11.3, low: 10.8, close: 11.2 },
      prior20High: 11,
      atr60m: 1,
      volumeRatio60m: 1.5,
      extensionRiskScore: 30
    });
    assert.equal(confirmed.triggered, true);

    const vetoed = buildBreakoutAssessment({
      daily_trend: "strong_uptrend",
      latestHour: { open: 10.9, high: 11.3, low: 10.8, close: 11.2 },
      prior20High: 11,
      atr60m: 1,
      volumeRatio60m: 1.5,
      extensionRiskScore: 82
    });
    assert.equal(vetoed.triggered, false);
    assert.equal(vetoed.not_overextended, false);
  });

  it("extension risk is an explicit weighted chase penalty with a hard new-entry veto", () => {
    const risk = buildExtensionRisk({
      emaDistanceAtr: 2,
      returnZScore5: 3,
      volumeRatio60m: 3,
      latestHour: { open: 10, high: 11, low: 9.9, close: 10.95 }
    });
    assert.ok(risk.score >= 75);
    assert.equal(risk.veto_new_entry, true);
    assert.equal(risk.level, "high");
  });

  it("entry state machine distinguishes extended, pullback, setup and triggered", () => {
    const baseRebound = { score: 30, confirmed: false, touched_support: true };
    const baseBreakout = { score: 20, triggered: false, broke_resistance: false };
    const lowRisk = { score: 10, veto_new_entry: false };
    assert.equal(buildEntryState({
      daily_trend: "strong_uptrend", emaDistanceAtr: 1.4,
      reboundAssessment: baseRebound, breakoutAssessment: baseBreakout, extensionRisk: lowRisk
    }).entry_state, "EXTENDED");
    assert.equal(buildEntryState({
      daily_trend: "strong_uptrend", emaDistanceAtr: 0.3,
      reboundAssessment: baseRebound, breakoutAssessment: baseBreakout, extensionRisk: lowRisk
    }).entry_state, "PULLBACK");
    assert.equal(buildEntryState({
      daily_trend: "strong_uptrend", emaDistanceAtr: 0.3,
      reboundAssessment: { ...baseRebound, score: 60 }, breakoutAssessment: baseBreakout, extensionRisk: lowRisk
    }).entry_state, "SETUP");
    const triggered = buildEntryState({
      daily_trend: "strong_uptrend", emaDistanceAtr: 0.2,
      reboundAssessment: { score: 85, confirmed: true, touched_support: true },
      breakoutAssessment: baseBreakout, extensionRisk: lowRisk
    });
    assert.equal(triggered.entry_state, "TRIGGERED");
    assert.equal(triggered.position_action, "NONE");
    assert.equal(triggered.position_context_required, true);
  });

  it("resolveExitSignal grades exits", () => {
    assert.equal(
      resolveExitSignal({ daily_trend: "downtrend", hourlyBreakdown: false, closeBelowHourlyEma20: false }),
      "sell"
    );
    assert.equal(
      resolveExitSignal({ daily_trend: "strong_uptrend", hourlyBreakdown: true, closeBelowHourlyEma20: true }),
      "reduce"
    );
    assert.equal(
      resolveExitSignal({ daily_trend: "weak_uptrend", hourlyBreakdown: false, closeBelowHourlyEma20: true }),
      "warning"
    );
  });

  it("does not turn a recovering long-trend mismatch into a forced SELL", () => {
    assert.equal(
      resolveExitSignal({
        daily_trend: "downtrend",
        dailyTrendDown: false,
        dailyCloseBelowEma20: false,
        hourlyBreakdown: false,
        closeBelowHourlyEma20: false
      }),
      "warning"
    );
    assert.equal(
      resolveExitSignal({
        daily_trend: "downtrend",
        dailyTrendDown: true,
        dailyCloseBelowEma20: true,
        hourlyBreakdown: false,
        closeBelowHourlyEma20: false
      }),
      "sell"
    );
  });

  it("separates exit state from legacy sell/reduce strings", () => {
    assert.equal(resolveExitState("none"), "SAFE");
    assert.equal(resolveExitState("warning"), "WARNING");
    assert.equal(resolveExitState("reduce"), "TRIGGERED");
    assert.equal(resolveExitState("sell"), "TRIGGERED");
  });

  it("resolveAction keeps BUY only when entry and no sell/reduce", () => {
    assert.equal(resolveAction({ exit_signal: "sell", entry_type: "pullback_entry" }), "SELL");
    assert.equal(resolveAction({ exit_signal: "reduce", entry_type: "breakout_entry" }), "HOLD");
    assert.equal(resolveAction({ exit_signal: "none", entry_type: "pullback_entry" }), "BUY");
  });

  it("buildConfidenceComponents is weighted not simple average", () => {
    const cc = buildConfidenceComponents({
      daily_trend: "strong_uptrend",
      entry_type: "breakout_entry",
      dataQualityScore: 80,
      factorHealth: "strong",
      exit_signal: "none"
    });
    assert.ok(cc.final_confidence >= 75);
    assert.equal(typeof cc.trend_confidence, "number");
    assert.equal(typeof cc.entry_confidence, "number");
  });

  it("separates signed direction, signal strength and evidence confidence", () => {
    const cc = buildConfidenceComponents({
      daily_trend: "downtrend",
      entry_type: "none",
      entry_state: "INVALID",
      dataQualityScore: 90,
      factorHealth: "good",
      exit_signal: "sell",
      exit_state: "TRIGGERED"
    });
    assert.ok(cc.signal_direction < 0);
    assert.ok(cc.signal_strength > 0);
    assert.ok(cc.evidence_confidence > 0);
    assert.notEqual(cc.signal_strength, cc.evidence_confidence);
  });
});
