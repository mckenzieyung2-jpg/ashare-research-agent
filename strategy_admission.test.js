const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  registry,
  resolveRegimeEvidence,
  evaluateStrategyRegimeEligibility,
  buildAdmissionRegimeSelection,
  buildStrategyRouteDecision
} = require("./strategy_admission");

describe("strategy admission regime gate", () => {
  it("places market-regime eligibility before walk-forward and sealed OOS", () => {
    const gates = registry.required_gates;
    assert.ok(gates.indexOf("market_regime_eligibility") < gates.indexOf("regime_matched_walk_forward"));
    assert.ok(gates.indexOf("market_regime_eligibility") < gates.indexOf("sealed_oos"));
  });

  it("does not invent a strategy choice when regime is unknown", () => {
    const selection = buildAdmissionRegimeSelection({ regime: "unknown" });
    assert.equal(selection.regime_evidence.evidence_status, "UNAVAILABLE");
    assert.equal(selection.preferred_strategy_ids.length, 0);
    assert.equal(selection.unavailable_strategy_ids.length, 6);
  });

  it("treats weak probabilistic dominance as unavailable", () => {
    const evidence = resolveRegimeEvidence({
      regime: "sideways",
      bull_prob: 0.34,
      sideways_prob: 0.36,
      high_vol_prob: 0.3
    });
    assert.equal(evidence.available, false);
    assert.equal(evidence.reason, "market_regime_probability_ambiguous");
  });

  it("prefers trend strategies in a sufficiently evidenced uptrend", () => {
    const selection = buildAdmissionRegimeSelection({
      regime: "trending_up",
      bull_prob: 0.7,
      sideways_prob: 0.2,
      high_vol_prob: 0.1
    });
    assert.ok(selection.preferred_strategy_ids.includes("breakout"));
    assert.ok(selection.preferred_strategy_ids.includes("momentum_20"));
    assert.ok(selection.suppressed_strategy_ids.includes("mean_reversion"));
  });

  it("prefers mean reversion in sideways markets", () => {
    const selection = buildAdmissionRegimeSelection({
      regime: "sideways",
      bull_prob: 0.2,
      sideways_prob: 0.65,
      high_vol_prob: 0.15
    });
    assert.ok(selection.preferred_strategy_ids.includes("mean_reversion"));
    assert.ok(selection.preferred_strategy_ids.includes("multi_factor"));
    assert.ok(selection.suppressed_strategy_ids.includes("breakout"));
  });

  it("blocks new entries but keeps exits enabled in high-vol down regimes", () => {
    const result = evaluateStrategyRegimeEligibility("multi_factor", {
      regime: "high_vol_down",
      bull_prob: 0.1,
      sideways_prob: 0.15,
      high_vol_prob: 0.75
    });
    assert.equal(result.selection_status, "BLOCKED");
    assert.equal(result.new_entry_eligible, false);
    assert.equal(result.exit_evaluation_enabled, true);
  });

  it("keeps admission routing research-only until OOS comparison proves value", () => {
    const selection = buildAdmissionRegimeSelection({ regime: "trending_up" });
    assert.equal(selection.guard.changes_backtest_strategy_automatically, false);
    assert.equal(selection.guard.places_orders, false);
    assert.equal(selection.validation_requirements.oos_router_comparison_required, true);
  });

  it("registers only real executable strategies plus the NO_TRADE guard", () => {
    const ids = registry.strategies.map((row) => row.strategy_id);
    assert.deepEqual(ids, ["ema_macd_vol", "ma_cross_10_30", "momentum_20", "mean_reversion", "breakout", "multi_factor", "NO_TRADE"]);
    assert.equal(registry.research_only_concepts.includes("leader_relay"), true);
  });

  it("does not permit new entries without a validated parameter set", () => {
    const route = buildStrategyRouteDecision({
      snapshot_id: "eco-fixture",
      snapshot_hash: "fixture",
      as_of: "2026-09-14T01:10:00Z",
      confidence: 90,
      dimensions: {
        macro_liquidity: { direction: "neutral" },
        market_breadth: { direction: "neutral" },
        speculation_ecology: { score: 20 }
      },
      conflicts: [],
      missing_evidence: []
    }, {
      regime: "sideways",
      bull_prob: 0.15,
      sideways_prob: 0.7,
      high_vol_prob: 0.15
    });
    assert.equal(route.selected_strategy_id, "mean_reversion");
    assert.equal(route.parameter_set.available, false);
    assert.equal(route.risk_override.parameter_gate_passed, false);
    assert.equal(route.risk_override.new_entries_allowed, false);
    assert.equal(route.risk_override.position_cap, 0);
    assert.ok(route.risk_override.reasons.includes("validated_parameter_set_unavailable"));
  });
});
