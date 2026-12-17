const test = require("node:test");
const assert = require("node:assert/strict");
const { buildResearchConfidence } = require("./research_confidence");

test("research confidence exposes independent bounded dimensions", () => {
  const confidence = buildResearchConfidence({
    factor_diagnostics: { usable: true, rank_ic: 0.06 },
    rolling_ic: { usable: true, rank_ic_ir: 0.25 },
    purged_cv: { usable: true, mean_test_ic: 0.03 },
    feature_correlation: { high_pairs: [] }
  }, { accepted: true }, { score: 92, issues: [] });
  assert.equal(confidence.gate, "accept");
  assert.ok(confidence.score >= 0 && confidence.score <= 100);
  for (const key of ["predictive_strength", "temporal_stability", "oos_robustness", "uniqueness", "data_quality"]) {
    assert.ok(Number.isFinite(confidence[key]));
  }
});

test("hard reject caps confidence and preserves reasons", () => {
  const confidence = buildResearchConfidence(
    { factor_diagnostics: { usable: true, rank_ic: 0.2 } },
    { hard_reject: true, hard_rejection_reasons: ["leakage_risk"] },
    { score: 100 }
  );
  assert.equal(confidence.gate, "hard_reject");
  assert.ok(confidence.score <= 20);
  assert.deepEqual(confidence.reasons, ["leakage_risk"]);
});
