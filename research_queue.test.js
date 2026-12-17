const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  buildResearchQueue,
  computePriorityScore,
  isHardExcludedFromQueue,
  resolveQueueTier,
  formatResearchQueueSection,
  DEFAULTS
} = require("./research_queue");
const { classifyRowTier, partitionResultsIntoTiers } = require("./scanner_tiers");

function baseRow(overrides = {}) {
  return {
    symbol: "000027.SZ",
    name: "深圳能源",
    skipped: false,
    final_score: 78,
    trend_score: 72,
    tape_heat_score: 65,
    risk_score: 70,
    research_quality_score: 68,
    validation_layer: "full_validation",
    candidate: true,
    risk_reasons: [],
    source: "akshare_sina",
    data_quality: { score: 82 },
    factor_acceptance: {
      accepted: true,
      hard_reject: false,
      soft_reject: false,
      hard_rejection_reasons: [],
      soft_reject_reasons: []
    },
    rank_ic: 0.035,
    primary_reasons: ["趋势与量价配合"],
    primary_risks: ["波动偏高"],
    candidate_type: "volume_price_momentum",
    candidate_stage: "confirmation",
    early_signal_score: 58,
    chase_risk_score: 32,
    chase_risk_level: "low",
    ...overrides
  };
}

describe("research_queue", () => {
  it("hard_reject excluded from queue", () => {
    const row = baseRow({
      factor_acceptance: {
        accepted: false,
        hard_reject: true,
        hard_rejection_reasons: ["mock_data"],
        soft_reject: false
      }
    });
    assert.equal(isHardExcludedFromQueue(row), true);
    const tiers = partitionResultsIntoTiers([row]);
    const q = buildResearchQueue([row], tiers);
    assert.equal(q.length, 0);
  });

  it("soft_reject near_miss can enter watch tier", () => {
    const row = baseRow({
      final_score: 62,
      validation_layer: "factor_diagnostics",
      candidate: false,
      factor_acceptance: {
        accepted: false,
        hard_reject: false,
        soft_reject: true,
        soft_reject_reasons: ["robustness_unstable_segment"]
      },
      research_quality_score: 52
    });
    const tiers = partitionResultsIntoTiers([row]);
    const q = buildResearchQueue([row], tiers, { limit: 5 });
    assert.ok(q.length >= 1);
    assert.equal(q[0].queue_tier, "watch");
    assert.ok(q[0].why_research.some((w) => /观察|近失|不是买入/.test(w)));
    assert.ok(["alpha_research", "mtf_signal"].includes(q[0].next_tool));
  });

  it("full_validation ranks above lite_screen", () => {
    const full = baseRow({ symbol: "000001.SZ", validation_layer: "full_validation", final_score: 70 });
    const lite = baseRow({
      symbol: "000002.SZ",
      validation_layer: "lite_screen",
      final_score: 72,
      factor_acceptance: { accepted: false, soft_reject: true, soft_reject_reasons: ["factor_health_weak"] }
    });
    const results = [lite, full];
    const tiers = partitionResultsIntoTiers(results);
    const q = buildResearchQueue(results, tiers, { limit: 5 });
    assert.ok(q.length >= 2);
    const fullIdx = q.findIndex((x) => x.symbol === "000001.SZ");
    const liteIdx = q.findIndex((x) => x.symbol === "000002.SZ");
    assert.ok(fullIdx >= 0 && liteIdx >= 0);
    assert.ok(fullIdx < liteIdx);
    assert.ok(computePriorityScore(full) > computePriorityScore(lite));
  });

  it("research_queue_limit respected", () => {
    const rows = Array.from({ length: 8 }, (_, i) =>
      baseRow({ symbol: `60051${i}.SH`, name: `T${i}`, final_score: 60 + i })
    );
    const tiers = partitionResultsIntoTiers(rows);
    const q = buildResearchQueue(rows, tiers, { limit: 3 });
    assert.equal(q.length, 3);
  });

  it("research queue preserves dual-pool inference context", () => {
    const poolContext = {
      schema: "research_universe.candidate_context.v1",
      pool: "opportunity_only",
      inference_policy: {
        ml_prediction_allowed: false,
        scanner_only: true,
        reasons: ["distribution_drift_unavailable"]
      }
    };
    const row = baseRow({ pool_context: poolContext });
    const tiers = partitionResultsIntoTiers([row]);
    const q = buildResearchQueue([row], tiers);
    assert.deepEqual(q[0].pool_context, poolContext);
  });

  it("extended stage with high chase uses wait_for_pullback", () => {
    const row = baseRow({
      candidate_stage: "extended",
      chase_risk_level: "high",
      chase_risk_score: 72,
      final_score: 76
    });
    const tiers = partitionResultsIntoTiers([row]);
    const q = buildResearchQueue([row], tiers, { limit: 3 });
    assert.ok(q.length >= 1);
    assert.equal(q[0].next_tool, "wait_for_pullback");
    assert.ok(q[0].why_not_buy_now.length >= 1);
  });

  it("formatResearchQueueSection states not buy advice", () => {
    const text = formatResearchQueueSection([
      {
        rank: 1,
        symbol: "000027.SZ",
        name: "深圳能源",
        candidate_stage: "early_watch",
        final_score: 55,
        early_signal_score: 72,
        chase_risk_score: 40,
        chase_risk_level: "medium",
        queue_tier: "watch",
        priority_score: 62,
        validation_layer: "factor_diagnostics",
        next_tool: "mtf_signal",
        why_research: ["早期异动"],
        why_not_buy_now: ["趋势尚未确认"],
        blocking_risks: ["soft_reject"],
        required_checks: ["mtf_signal", "alpha_research"]
      }
    ]);
    assert.match(text, /不是买入建议/);
    assert.match(text, /趋势确认分/);
    assert.match(text, /早期异动分/);
    assert.match(text, /追高风险/);
  });

  it("missing fields use defaults without throw", () => {
    const row = {
      symbol: "600519.SH",
      name: "茅台",
      skipped: false,
      validation_layer: "factor_diagnostics",
      factor_acceptance: { accepted: true, hard_reject: false, soft_reject: false },
      risk_reasons: []
    };
    assert.doesNotThrow(() => computePriorityScore(row));
    const score = computePriorityScore(row);
    assert.ok(Number.isFinite(score));
    assert.ok(score >= 0 && score <= 100);
    assert.doesNotThrow(() => buildResearchQueue([row], { strong: [row], watch: [] }, { limit: 5 }));
  });

  it("research_queue module does not invoke deep research runners", () => {
    const rq = fs.readFileSync(path.join(__dirname, "research_queue.js"), "utf8");
    assert.doesNotMatch(rq, /require\("\.\/research\/alpha_research_runner"\)/);
    assert.doesNotMatch(rq, /require\("\.\/research\/ml_alpha_engine"\)/);
    assert.doesNotMatch(rq, /runMlAlpha/);
  });

  it("high chase confirmation rows cannot enter high queue tier", () => {
    const row = baseRow({
      chase_risk_level: "high",
      chase_risk_score: 68,
      candidate_stage: "confirmation"
    });
    assert.equal(resolveQueueTier(row, 80), null);
  });
});
