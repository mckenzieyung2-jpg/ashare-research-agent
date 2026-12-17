const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { buildStrategyRouter, REGISTERED_STRATEGIES } = require("./market_ecology");
const { getStrategyNames } = require("../strategies");

const SCAN_MODES = ["default", "momentum", "value", "breakout", "volume_price"];

function regime(label, overrides = {}) {
  return {
    overall: {
      regime: label,
      regime_source: "real_index",
      degraded: false,
      bull_prob: 0.6,
      sideways_prob: 0.25,
      high_vol_prob: 0.15,
      ...overrides
    },
    style_regimes: {
      large_cap: { symbol: "000300.SH", label: "沪深300", regime: label, bull_prob: 0.6 },
      growth: { symbol: "399006.SZ", label: "创业板指", regime: label, bull_prob: 0.8 }
    },
    regime_source: "real_index",
    degraded: false
  };
}

const UNAVAILABLE_REGIME = {
  overall: {
    regime: "unknown",
    regime_source: "unavailable",
    degraded: true,
    unavailable_reasons: ["tushare_token_missing"]
  },
  style_regimes: {},
  regime_source: "unavailable",
  degraded: true
};

function router(regimeLabel, ecologyState) {
  return buildStrategyRouter(
    { state: ecologyState, drivers: [`ecology_${ecologyState}`], confidence: 80 },
    { market_regime: regime(regimeLabel) }
  );
}

describe("strategy_router driven by the real index regime", () => {
  it("router only names strategies that actually exist in the registry", () => {
    assert.deepEqual([...REGISTERED_STRATEGIES].sort(), [...getStrategyNames()].sort());
  });

  it("regime x ecology combinations resolve to a valid scan mode and disjoint strategy sets", () => {
    const combinations = [
      ["trending_up", "institutional_trend", "momentum"],
      ["trending_up", "hot_money_expansion", "volume_price"],
      ["trending_up", "crowded_distribution", "value"],
      ["sideways", "mixed_noise", "value"],
      ["sideways", "oversold_repair", "value"],
      ["sideways", "fast_theme_rotation", "volume_price"],
      ["high_vol_down", "panic_release", "default"],
      ["high_vol_down", "mixed_noise", "default"],
      ["high_vol_down", "retail_euphoria", "value"]
    ];
    for (const [regimeLabel, ecologyState, expectedMode] of combinations) {
      const out = router(regimeLabel, ecologyState);
      const label = `${regimeLabel}/${ecologyState}`;
      assert.equal(out.recommended_scan_mode, expectedMode, label);
      assert.ok(SCAN_MODES.includes(out.recommended_scan_mode), label);
      for (const name of [...out.recommended_strategies, ...out.suppressed_strategies]) {
        assert.ok(REGISTERED_STRATEGIES.includes(name), `${label} unknown strategy ${name}`);
      }
      const overlap = out.recommended_strategies.filter((name) => out.suppressed_strategies.includes(name));
      assert.deepEqual(overlap, [], `${label} recommends and suppresses the same strategy`);
      assert.equal(out.market_regime.regime, regimeLabel, label);
    }
  });

  it("a hot tape in a trending market adds breakout; a crowded one takes it away", () => {
    assert.ok(router("trending_up", "hot_money_expansion").recommended_strategies.includes("breakout"));
    assert.ok(router("trending_up", "crowded_distribution").suppressed_strategies.includes("breakout"));
    assert.equal(
      router("trending_up", "crowded_distribution").recommended_strategies.includes("momentum_20"),
      false
    );
  });

  it("a falling volatile market never recommends chasing", () => {
    const out = router("high_vol_down", "panic_release");
    assert.ok(out.suppressed_strategies.includes("breakout"));
    assert.ok(out.suppressed_strategies.includes("momentum_20"));
    assert.deepEqual(out.recommended_strategies, ["multi_factor"]);
  });

  it("reports which style benchmark is leading", () => {
    const out = router("trending_up", "institutional_trend");
    assert.equal(out.leading_style.style, "growth");
    assert.equal(out.leading_style.symbol, "399006.SZ");
  });

  it("no usable index means no recommendation at all", () => {
    const out = buildStrategyRouter(
      { state: "hot_money_expansion", drivers: ["leader_strength_high"], confidence: 80 },
      { market_regime: UNAVAILABLE_REGIME }
    );
    assert.equal(out.primary_style, "insufficient_evidence");
    assert.equal(out.recommended_scan_mode, null);
    assert.deepEqual(out.recommended_strategies, []);
    assert.deepEqual(out.suppressed_strategies, []);
    assert.ok(out.reasons.includes("index_benchmarks_unavailable"));
    assert.ok(out.reasons.includes("index:tushare_token_missing"));
    assert.equal(out.market_regime.source, "unavailable");
  });

  it("stays a shadow router: it cannot change scores, parameters, sorting, or place orders", () => {
    const out = router("trending_up", "hot_money_expansion");
    assert.equal(out.guard.changes_scanner_score, false);
    assert.equal(out.guard.changes_runtime_parameters, false);
    assert.equal(out.guard.changes_default_sort, false);
    assert.equal(out.guard.places_orders, false);
    assert.equal(out.guard.human_confirmation_required, true);
  });

  it("callers that pass no regime keep the legacy ecology verdict", () => {
    const out = buildStrategyRouter({ state: "crowded_distribution", drivers: [], confidence: 70 });
    assert.equal(out.primary_style, "capital_preservation");
    assert.equal(out.recommended_scan_mode, null);
    assert.ok(out.reasons.includes("market_regime_not_provided"));
  });
});
