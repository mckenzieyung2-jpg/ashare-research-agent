const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveCompositeRegime,
  resolveProbabilisticRegime,
  resolveMultiBenchmarkRegime,
  resolveStyleRegimeMatch,
  regimeWeight,
  hardRegimeWeight,
  regimeScanHints
} = require("./regime_gate");

describe("regime_gate probabilistic", () => {
  it("maps high_vol bear to high_vol_down hard label", () => {
    const c = resolveCompositeRegime({
      volatility: { regime: "high_vol", vol_ratio: 1.5, zscore: 1.2 },
      trend: { regime: "bear", spread_pct: -3 }
    });
    assert.equal(c.regime, "high_vol_down");
  });

  it("probabilities sum to approximately 1", () => {
    const p = resolveProbabilisticRegime({
      volatility: { regime: "high_vol", vol_ratio: 1.4, zscore: 0.8 },
      trend: { regime: "bull", spread_pct: 2.5 }
    });
    const sum = p.bull_prob + p.sideways_prob + p.high_vol_prob;
    assert.ok(Math.abs(sum - 1) < 1e-6);
    assert.ok(p.bull_prob >= 0 && p.sideways_prob >= 0 && p.high_vol_prob >= 0);
  });

  it("expectation weight lies between hard regime extremes for momentum", () => {
    const cfg = { trending_up_momentum_boost: 1.05, sideways_mean_reversion_boost: 1.04, high_vol_down_penalty: 0.72, default_weight: 1.0 };
    const wHigh = hardRegimeWeight("trending_up", "momentum", cfg);
    const wLow = hardRegimeWeight("high_vol_down", "momentum", cfg);
    const p = resolveProbabilisticRegime({
      volatility: { regime: "normal", vol_ratio: 1.0, zscore: 0 },
      trend: { regime: "neutral", spread_pct: 0 }
    });
    const wExp = regimeWeight(p, { signal_type: "momentum", ...cfg });
    assert.ok(wExp >= Math.min(wHigh, wLow) - 1e-9);
    assert.ok(wExp <= Math.max(wHigh, wLow) + 1e-9);
  });

  it("hard label regimeWeight still works", () => {
    const w = regimeWeight("trending_up", { signal_type: "momentum" });
    assert.ok(w > 1);
  });

  it("resolveMultiBenchmarkRegime blends style benchmarks", () => {
    const bull = resolveProbabilisticRegime({
      volatility: { regime: "normal", vol_ratio: 1.0, zscore: 0 },
      trend: { regime: "bull", spread_pct: 3 }
    });
    const sideways = resolveProbabilisticRegime({
      volatility: { regime: "low_vol", vol_ratio: 0.9, zscore: -0.2 },
      trend: { regime: "neutral", spread_pct: 0 }
    });
    const multi = resolveMultiBenchmarkRegime([
      { symbol: "000001.SZ", style: "main", regime: bull, primary: true },
      { symbol: "399001.SZ", style: "sme", regime: sideways },
      { symbol: "399006.SZ", style: "growth", regime: sideways }
    ]);
    assert.ok(multi.overall.regime);
    assert.ok(multi.style_regimes.main);
    assert.ok(multi.style_regimes.sme);
    const match = resolveStyleRegimeMatch({ name: "招商银行", sector: "银行" }, multi);
    assert.equal(match.inferred_style, "main");
  });

  it("regimeScanHints reads overall regime from multi-benchmark object", () => {
    const bull = resolveProbabilisticRegime({
      volatility: { regime: "normal", vol_ratio: 1.0, zscore: 0 },
      trend: { regime: "bull", spread_pct: 3 }
    });
    const multi = resolveMultiBenchmarkRegime([
      { symbol: "000001.SZ", style: "main", regime: bull, primary: true }
    ]);
    const hints = regimeScanHints(multi);
    assert.ok(hints.some((h) => h.includes("trending_up")));
    assert.ok(hints.some((h) => h.includes("Regime probs:")));
  });
});
