const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  scoreTrend,
  scoreTapeHeat,
  scoreNewsSentiment,
  scoreRisk,
  classifyCandidateType,
  buildScoreBreakdown,
  buildWatchReasons,
  toCompactResultRow,
  buildWeightedScoreComponents,
  formatWeightedScoreExplanation,
  computeBoundedScannerScore,
  resolveScanDepth,
  resolveEffectiveFastScan,
  formatChatCandidateSummary
} = require("./market_scanner");

function mockIndicators(overrides = {}) {
  return {
    close: 12,
    ema5: 12.2,
    ema20: 11.5,
    ema60: 10.8,
    macd_histogram: 0.05,
    rsi: 62,
    bb_upper: 11.8,
    volume_ratio: 1.8,
    recent_return_5d: 0.04,
    volatility: 0.03,
    atr: 0.2,
    turnover: 50000000,
    ...overrides
  };
}

function mockBars(n = 90) {
  return Array.from({ length: n }, (_, i) => ({
    date: `2025-01-${String((i % 28) + 1).padStart(2, "0")}`,
    open: 10 + i * 0.01,
    high: 10.5 + i * 0.01,
    low: 9.5 + i * 0.01,
    close: 10 + i * 0.02,
    volume: 1000000
  }));
}

describe("market_scanner scoring", () => {
  it("scoreTrend checks align with buildWatchReasons fields", () => {
    const trend = scoreTrend(mockIndicators());
    assert.equal(typeof trend.checks.ema5_gt_ema20, "boolean");
    assert.equal(typeof trend.checks.ema20_gt_ema60, "boolean");
    assert.equal(typeof trend.checks.close_gt_ema20, "boolean");
    assert.equal(typeof trend.checks.macd_histogram_gt_0, "boolean");
    assert.equal(typeof trend.checks.rsi_momentum_band, "boolean");
    assert.equal(typeof trend.checks.bb_breakout, "boolean");
    assert.equal(typeof trend.checks.volume_surprise_gt_1_5, "boolean");
    assert.equal(typeof trend.checks.atr_pct_ok, "boolean");
    assert.ok(Object.keys(trend.score_components).length > 0);

    const reasons = buildWatchReasons({
      checks: { trend: trend.checks, sentiment: scoreTapeHeat(mockIndicators()).checks },
      tape_heat_score: 70,
      factor_diagnostics: { factor_health: "good" },
      candidate_type: "trend_breakout",
      confidence: { level: "high" }
    });
    assert.ok(reasons.some((r) => r.includes("EMA20")));
  });

  it("splits tape heat from news sentiment", () => {
    const tape = scoreTapeHeat(mockIndicators());
    const overheated = scoreTapeHeat(mockIndicators({ recent_return_5d: 0.18, volume_ratio: 2.2 }));
    const newsOff = scoreNewsSentiment(mockIndicators(), {}, { skipped: true }, null);
    const newsOn = scoreNewsSentiment(mockIndicators(), {}, { used: true, sentiment_score: 72 }, null);
    assert.ok(tape.score >= 50);
    assert.ok(overheated.score < tape.score + 20);
    assert.ok(overheated.score_components.overheat_penalty < 0);
    assert.equal(newsOff.used, false);
    assert.equal(newsOff.score, null);
    assert.equal(newsOn.used, true);
    assert.equal(newsOn.score, 72);
  });

  it("scoreRisk emits risk_breakdown with configurable thresholds", () => {
    const item = { symbol: "000001.SZ", name: "测试" };
    const risk = scoreRisk(item, mockIndicators({ turnover: 500000 }), mockBars(), {
      risk_thresholds: { min_turnover: 10000000, pass_score_min: 60 }
    });
    assert.ok(risk.risk_breakdown);
    assert.ok(Array.isArray(risk.reasons));
  });

  it("classifyCandidateType returns known labels", () => {
    const indicators = mockIndicators();
    const trend = scoreTrend(indicators);
    const tape = scoreTapeHeat(indicators);
    const type = classifyCandidateType({
      trend,
      tapeHeat: tape,
      indicators,
      scanMode: "default",
      row: { final_score: 80, tech_mode_applied: false },
      newsSentiment: { used: false }
    });
    assert.ok(
      [
        "trend_breakout",
        "volume_price_momentum",
        "pullback_watch",
        "value_quality",
        "tech_momentum",
        "low_vol_stable",
        "reversal_candidate",
        "weak_candidate"
      ].includes(type)
    );
  });

  it("toCompactResultRow includes explainability fields", () => {
    const compact = toCompactResultRow({
      symbol: "000001.SZ",
      name: "测试",
      final_score: 80,
      factor_orientation: { rank_ic: 0.04 },
      oriented_signal: 0.2,
      rank_ic: 0.04,
      rank_ic_raw: -0.04,
      inverted: true,
      orientation_unstable: false,
      factor_acceptance: { accepted: true, rejection_reasons: [] },
      research_quality_score: 78,
      research_quality_components: { data_quality: 20 },
      score_components: { mode_reason: "default_pass_through" },
      value_score_components: null,
      market_regime: { regime: "sideways" },
      regime_probs: { bull_prob: 0.3, sideways_prob: 0.5, high_vol_prob: 0.2 },
      score_breakdown: { final_score: 80 },
      candidate_type: "volume_price_momentum",
      watch_level: "high",
      primary_reasons: ["量价热度强"],
      primary_risks: ["短期动量不强"],
      watchlist_pinned: true,
      pinned_reason: "watchlist_config"
    });
    assert.equal(compact.factor_orientation.rank_ic, 0.04);
    assert.equal(compact.oriented_signal, 0.2);
    assert.equal(compact.candidate_type, "volume_price_momentum");
    assert.equal(compact.watchlist_pinned, true);
    assert.equal(compact.pinned_reason, "watchlist_config");
  });

  it("resolveScanDepth maps fast to fast_limited validation", () => {
    assert.equal(resolveScanDepth({ depth: "fast" }).alpha_validation_level, "fast_limited");
    assert.equal(resolveScanDepth({}).depth, "fast");
  });

  it("resolveEffectiveFastScan blocks fast_scan when depth is balanced or full", () => {
    const smCfg = { fast_scan: true };
    assert.equal(resolveEffectiveFastScan({ depth: "balanced" }, resolveScanDepth({ depth: "balanced" }), smCfg), false);
    assert.equal(resolveEffectiveFastScan({ scanner_depth: "full" }, resolveScanDepth({ scanner_depth: "full" }), smCfg), false);
    assert.equal(resolveEffectiveFastScan({}, resolveScanDepth({}), smCfg), true);
    assert.equal(resolveEffectiveFastScan({ depth: "fast" }, resolveScanDepth({ depth: "fast" }), smCfg), true);
    assert.equal(resolveEffectiveFastScan({ fastScan: true }, resolveScanDepth({ depth: "balanced" }), smCfg), true);
  });

  it("buildScoreBreakdown keeps tape heat separate from news sentiment", () => {
    const breakdown = buildScoreBreakdown({
      base_signal_score: 70,
      trend_score: 75,
      tape_heat_score: 65,
      news_sentiment_score: 72,
      risk_score: 90,
      final_score: 72,
      data_quality_weight: 0.95
    });
    assert.equal(breakdown.base_signal_score, 70);
    assert.equal(breakdown.tape_heat_score, 65);
    assert.equal(breakdown.news_sentiment_score, 72);
    assert.equal(breakdown.final_score, 72);
    assert.equal("sentiment_score" in breakdown, false);
  });

  it("toCompactResultRow omits conflated sentiment_score field", () => {
    const compact = toCompactResultRow({
      symbol: "000001.SZ",
      name: "测试",
      final_score: 80,
      tape_heat_score: 68,
      news_sentiment_score: 62,
      trend_score: 75,
      risk_score: 88
    });
    assert.equal(compact.tape_heat_score, 68);
    assert.equal(compact.news_sentiment_score, 62);
    assert.equal("sentiment_score" in compact, false);
  });

  it("formatChatCandidateSummary separates tape heat and news sentiment", () => {
    const text = formatChatCandidateSummary({
      rank: 1,
      symbol: "000001.SZ",
      name: "测试",
      final_score: 82,
      candidate_type: "volume_price_momentum",
      watch_level: "high",
      trend_score: 75,
      tape_heat_score: 68,
      risk_score: 88,
      research_quality_score: 80,
      rank_ic: 0.03,
      news_sentiment_score: 62,
      why: ["量价热度强", "新闻情绪偏正"],
      cautions: ["短期动量不强"]
    });
    assert.match(text, /量价热度/);
    assert.match(text, /新闻情绪/);
    assert.doesNotMatch(text, /买入|卖出/);
  });

  it("buildScoreBreakdown documents score layers", () => {
    const breakdown = buildScoreBreakdown({
      base_signal_score: 70,
      trend_score: 75,
      tape_heat_score: 65,
      risk_score: 90,
      final_score: 72,
      data_quality_weight: 0.95
    });
    assert.equal(breakdown.base_signal_score, 70);
    assert.equal(breakdown.final_score, 72);
    assert.equal("sentiment_score" in breakdown, false);
    assert.ok(breakdown.weighted_score_components?.base?.base_signal_score);
  });

  it("buildWeightedScoreComponents explains low final_score with high trend", () => {
    const w = buildWeightedScoreComponents({
      trend_score: 72,
      tape_heat_score: 35,
      risk_score: 88,
      base_signal_score: 64,
      final_score: 16,
      data_quality_weight: 1,
      factor_health_weight: 0.35,
      regime_weight: 0.89,
      liquidity_weight: 1,
      alpha_stability_weight: 0.86,
      rank_ic_downweight: 0.92,
      factor_hard_reject: true,
      market_regime: { regime: "sideways" }
    });
    assert.equal(w.base.trend.contribution, 36);
    assert.equal(w.base.tape_heat.contribution, 10.5);
    assert.ok(w.major_penalties.length >= 2);
    assert.match(w.plain_language, /不是技术面差|Alpha|体制/);
    assert.equal(w.sequential_score_path.at(-1).stage, "final");
  });

  it("bounded scoring does not over-compress a strong candidate with several mild issues", () => {
    const score = computeBoundedScannerScore({
      base_signal_score: 75,
      research_confidence: { gate: "soft_reject", score: 62, reasons: ["limited fold count"] },
      regime_weight: 0.92,
      liquidity_weight: 0.9,
      crowding_penalty: 0.96
    });
    assert.equal(score.hard_rejected, false);
    assert.ok(score.final_score >= 55);
    assert.ok(score.penalties.every((row) => Math.abs(row.points) <= 12));
  });

  it("bounded scoring preserves hard rejection as a hard gate", () => {
    const score = computeBoundedScannerScore({
      base_signal_score: 90,
      research_confidence: { gate: "hard_reject", score: 10, reasons: ["failed OOS gate"] }
    });
    assert.equal(score.final_score, 0);
    assert.equal(score.hard_rejected, true);
  });

  it("unvalidated research receives no confidence reward", () => {
    const score = computeBoundedScannerScore({
      base_signal_score: 80,
      research_confidence: { gate: "unvalidated", score: 98, reasons: ["lite_screen_research_evidence_deferred"] }
    });
    assert.equal(score.final_score, 77);
    assert.equal(score.rewards.some((row) => row.name === "research_confidence"), false);
  });

  it("toCompactResultRow includes weighted_score_components", () => {
    const row = toCompactResultRow({
      symbol: "600522.SH",
      name: "中天科技",
      final_score: 65,
      trend_score: 70,
      tape_heat_score: 60,
      risk_score: 80,
      base_signal_score: 68,
      data_quality_weight: 1,
      factor_health_weight: 1.06,
      regime_weight: 0.89,
      liquidity_weight: 1,
      alpha_stability_weight: 1,
      rank_ic_downweight: 1,
      market_regime: { regime: "sideways" }
    });
    assert.ok(row.weighted_score_components);
    assert.ok(row.weighted_score_components.base.base_signal_score);
  });

  it("formatWeightedScoreExplanation includes base and multipliers", () => {
    const text = formatWeightedScoreExplanation({
      symbol: "600522.SH",
      name: "中天科技",
      final_score: 65,
      trend_score: 72,
      tape_heat_score: 46,
      risk_score: 88,
      base_signal_score: 72,
      factor_health_weight: 1.06,
      regime_weight: 0.89,
      liquidity_weight: 1,
      data_quality_weight: 1,
      alpha_stability_weight: 1,
      rank_ic_downweight: 1,
      market_regime: { regime: "sideways" }
    });
    assert.match(text, /最终分：65/);
    assert.match(text, /基础结构分/);
    assert.match(text, /Alpha 权重/);
    assert.match(text, /环境权重/);
  });

  it("default score contract reproduces the 0.5/0.3/0.2 base and stays read-only", () => {
    const weighted = buildWeightedScoreComponents({
      trend_score: 80,
      tape_heat_score: 60,
      risk_score: 50
    });
    assert.equal(weighted.base.base_signal_score, Math.round(80 * 0.5 + 60 * 0.3 + 50 * 0.2));
    assert.equal(weighted.base.trend.weight, 0.5);
    assert.equal(weighted.score_contract.router_writeback, false);
    assert.equal(weighted.score_contract.shadow_only, true);
  });
});
