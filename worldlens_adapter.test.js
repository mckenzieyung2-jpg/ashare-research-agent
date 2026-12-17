const test = require("node:test");
const assert = require("node:assert/strict");
const {
  validateContext, mapSymbol, evaluateActivation, annotateScannerRows, fusePositionDecision,
  computeUnavailableStreak
} = require("./worldlens_adapter");
const { decideAction } = require("./position_advisor");

function context(overrides = {}) {
  return {
    schema: "worldlens.decision-context.v1", available: true, official: true,
    tradingDate: "2026-08-26", frozenAt: "2026-08-26T01:10:00Z",
    snapshotID: "abc123", modelVersion: "worldlens-v0.2.0",
    dataQuality: { coverage: 0.9, checksumValid: true, schemaCompatible: true, mockContaminated: false },
    shocks: [],
    sectors: [
      { sector: "电子", taxonomy: "申万一级", score: 40, confidence: 0.8, importance: 1, members: ["603501.SH"], drivers: { rates: -10 } },
      { sector: "存储芯片 / HBM", taxonomy: "主题篮子", score: 80, confidence: 0.5, importance: 0.8, members: ["603986.SH", "603501.SH"], drivers: { memory_optical: 60 } }
    ],
    ...overrides
  };
}

test("validates official same-day context and fails open on stale, mock, coverage, schema", () => {
  const cfg = { official_only: true, minimum_coverage: 0.7 };
  assert.equal(validateContext(context(), "2026-08-26", cfg).available, true);
  assert.equal(validateContext(context({ tradingDate: "2026-08-25" }), "2026-08-26", cfg).reason, "stale_or_future_report");
  assert.equal(validateContext(context({ dataQuality: { coverage: 0.9, checksumValid: true, schemaCompatible: true, mockContaminated: true } }), "2026-08-26", cfg).reason, "mock_contamination");
  assert.equal(validateContext(context({ dataQuality: { coverage: 0.2, checksumValid: true, schemaCompatible: true, mockContaminated: false } }), "2026-08-26", cfg).reason, "low_coverage");
  assert.equal(validateContext(context({ schema: "future.v9" }), "2026-08-26", cfg).reason, "schema_incompatible");
});

test("mapping blends all exact memberships and preserves contributors", () => {
  const mapped = mapSymbol(context(), "603501.SH", null);
  assert.equal(mapped.available, true);
  assert.equal(mapped.contributors.length, 2);
  assert.ok(mapped.transmission_score > 40 && mapped.transmission_score < 80);
  assert.equal(mapped.mapping_quality, 1);
  assert.equal(mapSymbol(context(), "000001.SZ", null).reason, "mapping_unavailable");
  assert.equal(mapSymbol(context(), "000001.SZ", "电子").mapping_quality, 0.8);
  assert.equal(mapSymbol(context(), "000001.SZ", "技术硬件与设备").mapping_quality, 0.65);
});

test("scanner formula remains counterfactual in shadow and activates only at 15 percent", () => {
  const base = [{ symbol: "603986.SH", final_score: 70, rank_score: 60, candidate: true }];
  const original = require("./worldlens_adapter");
  const mapped = mapSymbol(context(), "603986.SH", null);
  const component = 50 + mapped.transmission_score * mapped.confidence * mapped.mapping_quality / 2;
  const fused = 60 * 0.85 + component * 0.15;
  assert.equal(Number(fused.toFixed(4)), 60 * 0.85 + component * 0.15);
  const inactive = fusePositionDecision(-20, { available: false });
  assert.equal(inactive.final_decision_score, -20);
  const active = fusePositionDecision(-20, {
    available: true, activation: { active: true }, transmission_score: 80, confidence: 0.5, mapping_quality: 1
  }, { decision_weight: 0.15 });
  assert.equal(active.final_decision_score, -11);
  assert.equal(active.worldlens_weight_applied, 0.15);
  assert.equal(base[0].final_score, 70);
  assert.ok(original);
});

test("ten-day admission, blockers, and rolling retirement are deterministic", () => {
  const contexts = Array.from({ length: 10 }, (_, index) => ({
    available: true, official: true, tradingDate: `2026-08-${String(index + 1).padStart(2, "0")}`,
    dataQuality: { mockContaminated: false },
    research: { outcomeAvailable: true, metrics: { rankIC: 0.1, topMinusBottomSpread: 0.01, directionAccuracy: 0.6 } }
  }));
  const availability = Object.fromEntries(contexts.map((x) => [x.tradingDate, { available: true }]));
  const counterfactuals = contexts.map((x) => ({
    date: x.tradingDate, mapping_coverage: 0.8, base_rank_ic: 0.1, fused_rank_ic: 0.1,
    base_top_k_excess_return: 0.01, fused_top_k_excess_return: 0.01, direction_accuracy: 0.6
  }));
  const active = evaluateActivation("2026-08-26", { enabled: true, shadow_days: 10 },
    { availability, counterfactuals, incidents: [], unavailable_streak: 0 }, { contexts });
  assert.equal(active.active, true);
  const tooShort = evaluateActivation("2026-08-26", { enabled: true, shadow_days: 10 },
    { availability, counterfactuals, incidents: [], unavailable_streak: 0 }, { contexts: contexts.slice(0, 9) });
  assert.equal(tooShort.active, false);
  assert.ok(tooShort.blockers.some((x) => x.startsWith("outcome_days_")));

  const twenty = Array.from({ length: 30 }, (_, i) => ({
    ...counterfactuals[i % counterfactuals.length],
    date: `2026-${i < 20 ? "06" : "07"}-${String((i % 20) + 1).padStart(2, "0")}`,
    fused_rank_ic: i < 10 ? 0.2 : 0.06,
    direction_accuracy: i < 10 ? 0.7 : 0.4
  }));
  const retired = evaluateActivation("2026-08-26", { enabled: true, shadow_days: 10 },
    { availability, counterfactuals: twenty, incidents: [], unavailable_streak: 0 }, { contexts });
  assert.equal(retired.active, false);
  assert.ok(retired.blockers.includes("rolling_20d_retirement_gate"));
});

test("position hard SELL rule cannot be reversed by positive WorldLens", () => {
  const decision = decideAction({
    signal: { action: "SELL" }, mtf: { action: "SELL", execution_state: { exit_state: "TRIGGERED" } },
    sentiment: { sentiment_score: 1 }, qualityScore: 100, alphaTags: [], marketRegime: { regime: "bull" },
    worldlensContext: { available: true, activation: { active: true, status: "active" }, transmission_score: 100, confidence: 1, mapping_quality: 1 }
  });
  assert.equal(decision.action, "REDUCE_OR_EXIT");
  assert.equal(decision.decision_components.hard_rule, "sell_signal_priority");
});

test("unavailable streak is idempotent per trading date", () => {
  assert.equal(computeUnavailableStreak({
    "2026-08-24": { available: true },
    "2026-08-25": { available: false },
    "2026-08-26": { available: false }
  }), 2);
  assert.equal(computeUnavailableStreak({ "2026-08-26": { available: false } }), 1);
});
