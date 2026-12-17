const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildMarketEcology, buildStrategyRouter } = require("./market_ecology");

function row(index, overrides = {}) {
  return {
    symbol: `600${String(index).padStart(3, "0")}.SH`,
    sector: index < 6 ? "AI" : "Energy",
    tape_heat_score: 72,
    attention_score: 74,
    chase_risk_score: 35,
    chase_risk_level: "medium",
    candidate_stage: "confirmation",
    realtime_overlay: {
      quote_status: "ok",
      intraday_return_pct: 3.5,
      upper_shadow_ratio: 1
    },
    ...overrides
  };
}

describe("market_ecology", () => {
  it("classifies leader strength plus relay breadth as hot-money expansion", () => {
    const rows = Array.from({ length: 10 }, (_, index) => row(index));
    const ecology = buildMarketEcology(rows, { market_regime: { regime: "sideways" }, as_of: "2026-08-11" });
    assert.equal(ecology.schema, "market_ecology.v2");
    assert.equal(ecology.state, "hot_money_expansion");
    assert.ok(ecology.speculative_capital.leader_strength.score >= 65);
    assert.ok(ecology.speculative_capital.relay_willingness.score >= 50);
    assert.equal(ecology.guard.changes_scanner_score, false);
    assert.equal(ecology.speculative_capital.rotation_speed.available, false);
  });

  it("prefers distribution risk over a superficially hot snapshot", () => {
    const rows = Array.from({ length: 10 }, (_, index) => row(index, {
      tape_heat_score: 88,
      attention_score: 90,
      chase_risk_score: 78,
      chase_risk_level: "high",
      candidate_stage: "extended",
      realtime_overlay: { quote_status: "ok", intraday_return_pct: 7.5, upper_shadow_ratio: 5 }
    }));
    const ecology = buildMarketEcology(rows, { market_regime: { regime: "trending_up" } });
    assert.equal(ecology.state, "crowded_distribution");
    assert.ok(ecology.retail_sentiment.exhaustion.score >= 50);
    const router = buildStrategyRouter(ecology);
    assert.equal(router.schema, "strategy_router.v2");
    assert.equal(router.route_decision.shadow_only, true);
    assert.ok(router.executable_strategy_ids.includes("breakout"));
  });

  it("returns unknown instead of inventing ecology from a tiny sample", () => {
    const ecology = buildMarketEcology([row(1), row(2)], { minimum_usable_rows: 8 });
    assert.equal(ecology.state, "unknown");
    assert.equal(ecology.coverage.sufficient, false);
    assert.deepEqual(ecology.drivers, ["insufficient_scan_rows"]);
    assert.equal(buildStrategyRouter(ecology).primary_style, "NO_TRADE");
  });

  it("does not render missing sector or active-stage evidence as numeric zero", () => {
    const rows = Array.from({ length: 10 }, (_, index) => row(index, {
      sector: undefined,
      tape_heat_score: 20,
      candidate_stage: "extended"
    }));
    const ecology = buildMarketEcology(rows);
    assert.equal(ecology.coverage.sector_coverage, 0);
    assert.equal(ecology.speculative_capital.theme_concentration.available, false);
    assert.equal(ecology.speculative_capital.theme_diffusion.available, false);
    assert.equal(ecology.speculative_capital.theme_diffusion.score, null);
    assert.equal(ecology.speculative_capital.relay_willingness.available, false);
  });

  it("labels a measured zero relay proxy instead of implying direct hot-money evidence", () => {
    const rows = Array.from({ length: 10 }, (_, index) => row(index, { candidate_stage: "extended" }));
    const ecology = buildMarketEcology(rows);
    assert.equal(ecology.speculative_capital.relay_willingness.score, 0);
    assert.equal(ecology.speculative_capital.relay_willingness.available, true);
    assert.equal(
      ecology.speculative_capital.relay_willingness.interpretation,
      "candidate_stage_proxy_zero_no_confirmation_or_early_watch"
    );
  });

  it("keeps legacy strategies but makes them conditional", () => {
    const ecology = buildMarketEcology(Array.from({ length: 10 }, (_, index) => row(index)), {
      market_regime: { regime: "sideways" }
    });
    const router = buildStrategyRouter(ecology, {
      market_regime: {
        regime: "sideways",
        bull_prob: 0.15,
        sideways_prob: 0.7,
        high_vol_prob: 0.15
      }
    });
    assert.ok(router.executable_strategy_ids.includes("multi_factor"));
    assert.equal(router.research_only_concepts.includes("leader_relay"), true);
    assert.ok(router.admission_regime_selection.preferred_strategy_ids.includes("mean_reversion"));
    assert.ok(router.admission_regime_selection.suppressed_strategy_ids.includes("breakout"));
    assert.equal(router.admission_regime_selection.guard.places_orders, false);
    assert.equal(router.guard.changes_runtime_parameters, false);
    assert.equal(router.guard.places_orders, false);
  });

  it("builds five evidence dimensions and preserves unavailable WorldLens macro", () => {
    const ecology = buildMarketEcology(Array.from({ length: 10 }, (_, index) => row(index)), {
      market_regime: { regime: "sideways", style_regimes: {} },
      worldlens_context: { schema: "worldlens.decision-context.v1", available: true }
    });
    assert.deepEqual(Object.keys(ecology.dimensions), [
      "macro_liquidity", "market_breadth", "flow_structure", "style_rotation", "speculation_ecology"
    ]);
    assert.equal(ecology.dimensions.macro_liquidity.status, "unavailable");
    assert.equal(ecology.dimensions.macro_liquidity.score, null);
    assert.match(ecology.snapshot_id, /^eco-[a-f0-9]{16}$/);
  });

  it("accepts WorldLens v2 macro evidence without converting missing FRED fields to zero", () => {
    const ecology = buildMarketEcology(Array.from({ length: 10 }, (_, index) => row(index)), {
      market_regime: { regime: "sideways", style_regimes: {} },
      worldlens_context: {
        schema: "worldlens.decision-context.v2",
        available: true,
        frozenAt: "2026-09-14T01:10:00Z",
        macroLiquidity: {
          available: true,
          status: "partial",
          score: -22,
          confidence: 61,
          sources: ["worldlens_shock_proxy"],
          supportingEvidence: ["external_risk_easing"],
          contradictingEvidence: ["usd_strength"],
          missingFields: ["fred:DFF"],
          rawMetrics: { fredDFF: null }
        }
      }
    });
    const macro = ecology.dimensions.macro_liquidity;
    assert.equal(macro.status, "partial");
    assert.equal(macro.score, -22);
    assert.equal(macro.raw_metrics.fredDFF, null);
    assert.ok(macro.missing_fields.includes("fred:DFF"));
  });

  it("routes high-vol-down to formal NO_TRADE", () => {
    const marketRegime = { regime: "high_vol_down", bull_prob: 0.1, sideways_prob: 0.1, high_vol_prob: 0.8 };
    const ecology = buildMarketEcology(Array.from({ length: 10 }, (_, index) => row(index)), { market_regime: marketRegime });
    const router = buildStrategyRouter(ecology, { market_regime: marketRegime });
    assert.equal(router.route_decision.selected_strategy_id, "NO_TRADE");
    assert.equal(router.route_decision.risk_override.new_entries_allowed, false);
  });
});
