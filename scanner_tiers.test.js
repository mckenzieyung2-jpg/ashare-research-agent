const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  classifyRowTier,
  partitionResultsIntoTiers,
  enrichScanPayloadWithTiers,
  buildTieredRecommendations,
  extractSoftRejectReasons,
  formatScanTopReport,
  hasTechnicalHighlights
} = require("./scanner_tiers");

function mockValidRow(overrides = {}) {
  return {
    symbol: "000001.SZ",
    name: "测试银行",
    skipped: false,
    final_score: 72,
    trend_score: 68,
    tape_heat_score: 70,
    risk_score: 85,
    candidate: true,
    risk_reasons: [],
    factor_acceptance: {
      accepted: true,
      hard_reject: false,
      soft_reject: false,
      rejection_reasons: [],
      hard_rejection_reasons: [],
      soft_reject_reasons: [],
      confidence_level: "high"
    },
    factor_diagnostics: { factor_health: "good", rank_ic: 0.04 },
    primary_reasons: ["趋势结构良好"],
    primary_risks: ["短期动量不强"],
    candidate_type: "volume_price_momentum",
    watch_level: "high",
    news_sentiment_score: null,
    ...overrides
  };
}

describe("scanner_tiers", () => {
  it("never promotes lite unvalidated evidence to strong", () => {
    const row = mockValidRow({
      candidate: true,
      final_score: 88,
      factor_acceptance: { accepted: false, unvalidated: true, validation_status: "deferred" },
      research_confidence: { gate: "unvalidated", score: 95 }
    });
    assert.equal(classifyRowTier(row), "watch");
  });
  it("classifies strong when factor accepted and candidate", () => {
    assert.equal(classifyRowTier(mockValidRow()), "strong");
  });

  it("classifies watch on soft factor reject with highlights", () => {
    const row = mockValidRow({
      candidate: false,
      factor_acceptance: {
        accepted: false,
        hard_reject: false,
        soft_reject: true,
        rejection_reasons: ["factor_health_weak"],
        hard_rejection_reasons: [],
        soft_reject_reasons: ["factor_health_weak"]
      }
    });
    assert.equal(classifyRowTier(row), "watch");
    assert.ok(extractSoftRejectReasons(row).includes("factor_health_weak"));
  });

  it("classifies rejected on hard skip reasons", () => {
    const row = { symbol: "000002.SZ", name: "X", skipped: true, reason: "insufficient daily bars" };
    assert.equal(classifyRowTier(row), "rejected");
  });

  it("partitionResultsIntoTiers never returns all empty for mixed input", () => {
    const results = [
      mockValidRow(),
      mockValidRow({
        symbol: "600519.SH",
        factor_acceptance: {
          accepted: false,
          soft_reject: true,
          hard_reject: false,
          soft_reject_reasons: ["robustness_unstable_segment"],
          rejection_reasons: ["robustness_unstable_segment"]
        },
        candidate: false
      }),
      { symbol: "000003.SZ", name: "坏数据", skipped: true, reason: "insufficient daily bars" }
    ];
    const tiers = partitionResultsIntoTiers(results);
    assert.equal(tiers.strong.length, 1);
    assert.equal(tiers.watch.length, 1);
    assert.equal(tiers.rejected.length, 1);
  });

  it("recommendations use WATCH not BUY for soft rejected", () => {
    const watchRow = mockValidRow({
      factor_acceptance: {
        accepted: false,
        soft_reject: true,
        hard_reject: false,
        soft_reject_reasons: ["rank_ic_below_min:0.015<0.02"],
        rejection_reasons: ["rank_ic_below_min:0.015<0.02"]
      },
      candidate: false,
      signal: "BUY"
    });
    const recs = buildTieredRecommendations([], [watchRow], [], 3);
    assert.equal(recs.length, 1);
    assert.equal(recs[0].decision_tier, "watch_only");
    assert.equal(recs[0].signal, "WATCH");
    assert.ok(recs[0].why_not_stronger);
    assert.ok(recs[0].soft_reject_reasons.length > 0);
  });

  it("enrichScanPayloadWithTiers adds four-layer structure", () => {
    const results = [
      mockValidRow(),
      mockValidRow({
        symbol: "600036.SH",
        factor_acceptance: {
          accepted: false,
          soft_reject: true,
          hard_reject: false,
          soft_reject_reasons: ["factor_health_weak"],
          rejection_reasons: ["factor_health_weak"]
        },
        candidate: false
      })
    ];
    const base = {
      summary: { scanned: 2, valid: 2, candidates: 1 },
      universe_meta: { scanner_depth: "balanced", alpha_validation_level: "balanced", market_regime: { regime: "sideways" } },
      results: [],
      recommendations: []
    };
    const out = enrichScanPayloadWithTiers(base, results, { topN: 5, scanTopMode: true });
    assert.equal(out.mode, "scan_top");
    assert.equal(out.scanner_depth, "balanced");
    assert.equal(out.alpha_validation_level, "balanced");
    assert.ok(Array.isArray(out.strong_candidates));
    assert.ok(Array.isArray(out.watch_candidates));
    assert.ok(out.watch_candidates[0].suggested_next_step);
    assert.ok(out.watch_candidates[0].soft_reject_reasons.length > 0);
    assert.ok(out.diagnostics);
    assert.equal(out.recommendations[0].decision_tier, "strong_candidate");
  });

  it("backward compat results fall back to watch when no strong", () => {
    const results = [
      mockValidRow({
        factor_acceptance: {
          accepted: false,
          soft_reject: true,
          hard_reject: false,
          soft_reject_reasons: ["factor_health_weak"],
          rejection_reasons: ["factor_health_weak"]
        },
        candidate: false
      })
    ];
    const out = enrichScanPayloadWithTiers({ summary: { scanned: 1, valid: 1 }, universe_meta: {}, results: [] }, results, {
      topN: 3,
      scanTopMode: true
    });
    assert.equal(out.strong_candidates.length, 0);
    assert.ok(out.results.length > 0);
    assert.equal(out.results[0].symbol, "000001.SZ");
  });

  it("formatScanTopReport mentions watch when strong empty", () => {
    const text = formatScanTopReport({
      scanner_depth: "balanced",
      alpha_validation_level: "balanced",
      universe_meta: { funnel: { pre_pool_count: 300, deep_scan_count: 80 } },
      summary: { strong_count: 0, watch_count: 2, rejected_count: 5, valid: 7, scanned: 80 },
      watch_candidates: [
        {
          symbol: "000001.SZ",
          name: "测试",
          final_score: 65,
          candidate_type: "pullback_watch",
          soft_reject_reasons: ["factor_health_weak"],
          primary_reasons: ["趋势回踩"],
          primary_risks: ["MACD 动能尚未转强"],
          suggested_next_step: "alpha_research"
        }
      ],
      diagnostics: { top_reject_reasons: [{ reason: "factor_health_weak", count: 2 }] }
    });
    assert.match(text, /严格验证下没有正式候选/);
    assert.match(text, /观察/);
    assert.match(text, /勿直接 BUY\/SELL/);
  });

  it("hasTechnicalHighlights detects tape heat", () => {
    assert.equal(hasTechnicalHighlights({ tape_heat_score: 65, final_score: 40 }), true);
    assert.equal(hasTechnicalHighlights({ final_score: 30 }), false);
  });

  it("recommendations exclude extended and high chase rows", () => {
    const extended = mockValidRow({
      symbol: "600000.SH",
      candidate_stage: "extended",
      chase_risk_level: "high",
      chase_risk_score: 70,
      signal: "BUY"
    });
    const recs = buildTieredRecommendations([extended], [], [], 3);
    assert.equal(recs.length, 0);
  });
});
