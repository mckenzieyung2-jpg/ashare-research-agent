const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { evaluateFactorAcceptance } = require("./factor_acceptance_gate");
const { computeResearchQualityScore } = require("./research_quality_score");
const { resolveCompositeRegime, regimeWeight } = require("./regime_gate");

describe("factor_acceptance_gate", () => {
  it("accepts strong diagnostics", () => {
    const gate = evaluateFactorAcceptance({
      factor_diagnostics: {
        usable: true,
        sample_size: 80,
        rank_ic: 0.05,
        ic: 0.04,
        factor_health: "strong"
      },
      rolling_ic: { usable: true, rank_ic_ir: 0.25 },
      robustness: { usable: true, verdict: "stable" },
      overfit: { usable: true, warning: null }
    });
    assert.equal(gate.accepted, true);
    assert.equal(gate.confidence_level, "high");
  });

  it("rejects weak sample and rank_ic", () => {
    const gate = evaluateFactorAcceptance({
      factor_diagnostics: {
        usable: true,
        sample_size: 10,
        rank_ic: 0.005,
        factor_health: "weak"
      }
    });
    assert.equal(gate.accepted, false);
    assert.equal(gate.hard_reject, true);
    assert.ok(gate.hard_rejection_reasons.some((r) => r.includes("insufficient_samples")));
  });

  it("soft rejects near-miss rank_ic and weak factor health when samples ok", () => {
    const gate = evaluateFactorAcceptance({
      factor_diagnostics: {
        usable: true,
        sample_size: 80,
        rank_ic: 0.015,
        factor_health: "weak"
      },
      rolling_ic: { usable: true, rank_ic_ir: 0.25 },
      robustness: { usable: true, verdict: "stable" },
      overfit: { usable: true, warning: null }
    });
    assert.equal(gate.soft_reject, true);
    assert.equal(gate.hard_reject, false);
    assert.ok(gate.soft_reject_reasons.some((r) => r.includes("rank_ic_below_min")));
    assert.ok(gate.soft_reject_reasons.includes("factor_health_weak"));
  });

  it("soft rejects unstable robustness verdicts", () => {
    const gate = evaluateFactorAcceptance({
      factor_diagnostics: {
        usable: true,
        sample_size: 80,
        rank_ic: 0.04,
        factor_health: "good"
      },
      rolling_ic: { usable: true, rank_ic_ir: 0.25 },
      robustness: { usable: true, verdict: "unstable_segment" },
      overfit: { usable: true, warning: null }
    });
    assert.equal(gate.soft_reject, true);
    assert.ok(gate.soft_reject_reasons.some((r) => r.includes("robustness_unstable_segment")));
  });

  it("soft rejects low rolling IR", () => {
    const gate = evaluateFactorAcceptance({
      factor_diagnostics: {
        usable: true,
        sample_size: 80,
        rank_ic: 0.04,
        factor_health: "good"
      },
      rolling_ic: { usable: true, rank_ic_ir: 0.05 },
      robustness: { usable: true, verdict: "stable" },
      overfit: { usable: true, warning: null }
    });
    assert.equal(gate.soft_reject, true);
    assert.ok(gate.factor_health_weight_override < 1);
  });

  it("rejects collinearity when factor appears as pair.b", () => {
    const gate = evaluateFactorAcceptance({
      factor_name: "scanner_style",
      factor_diagnostics: {
        usable: true,
        sample_size: 80,
        rank_ic: 0.05,
        factor_health: "strong"
      },
      rolling_ic: { usable: true, rank_ic_ir: 0.25 },
      robustness: { usable: true, verdict: "stable" },
      overfit: { usable: true, warning: null },
      feature_correlation: {
        high_pairs: [{ a: "momentum20", b: "scanner_style", r: 0.92 }]
      }
    });
    assert.equal(gate.accepted, false);
    assert.ok(gate.rejection_reasons.some((r) => r.includes("collinear_with_momentum20")));
  });
});

describe("research_quality_score", () => {
  it("caps soft rejects at 55 not 35", () => {
    const bundle = {
      factor_diagnostics: { usable: true, sample_size: 80, rank_ic: 0.05, factor_health: "strong" },
      rolling_ic: { usable: true, rank_ic_ir: 0.3 },
      decay: { interpretation: "stable" },
      robustness: { usable: true, verdict: "stable" },
      overfit: { usable: true, warning: null }
    };
    const gate = evaluateFactorAcceptance({
      factor_diagnostics: {
        usable: true,
        sample_size: 80,
        rank_ic: 0.015,
        factor_health: "weak"
      },
      rolling_ic: bundle.rolling_ic,
      robustness: bundle.robustness,
      overfit: bundle.overfit
    });
    assert.equal(gate.soft_reject, true);
    assert.equal(gate.hard_reject, false);
    const rqs = computeResearchQualityScore(bundle, gate, { score: 85 });
    assert.ok(rqs.score > 35 && rqs.score <= 55);
  });

  it("returns bounded score with components", () => {
    const bundle = {
      factor_diagnostics: { usable: true, sample_size: 80, rank_ic: 0.05, factor_health: "strong" },
      rolling_ic: { usable: true, rank_ic_ir: 0.3 },
      decay: { interpretation: "stable" },
      robustness: { usable: true, verdict: "stable" },
      overfit: { usable: true, warning: null }
    };
    const gate = evaluateFactorAcceptance({ factor_diagnostics: bundle.factor_diagnostics, rolling_ic: bundle.rolling_ic, robustness: bundle.robustness, overfit: bundle.overfit });
    const rqs = computeResearchQualityScore(bundle, gate, { score: 85 });
    assert.ok(rqs.score >= 0 && rqs.score <= 100);
    assert.ok(rqs.components.data_quality > 0);
  });
});

describe("regime_gate", () => {
  it("maps high_vol bear to high_vol_down", () => {
    const c = resolveCompositeRegime({
      volatility: { regime: "high_vol" },
      trend: { regime: "bear" }
    });
    assert.equal(c.regime, "high_vol_down");
  });

  it("applies momentum boost in trending_up", () => {
    const w = regimeWeight("trending_up", { signal_type: "momentum" });
    assert.ok(w > 1);
  });
});
