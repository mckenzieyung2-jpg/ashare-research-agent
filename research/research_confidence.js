/**
 * One deterministic research-confidence contract for scanner consumption.
 * Each research evidence family contributes once; the scanner must not apply
 * legacy IC/health multipliers on top of this score.
 */

function clamp(value, min = 0, max = 100) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}

function round(value, digits = 2) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
}

function predictiveStrength(bundle = {}) {
  const diag = bundle.factor_diagnostics || {};
  if (diag.usable === false || diag.enabled === false) return 0;
  const rankIc = Math.abs(Number(diag.rank_ic ?? bundle.factor_orientation?.rank_ic ?? 0));
  return clamp(rankIc / 0.08 * 100);
}

function temporalStability(bundle = {}) {
  const rolling = bundle.rolling_ic || {};
  if (!rolling.usable) return bundle.factor_diagnostics?.usable ? 45 : 20;
  const ir = Math.abs(Number(rolling.rank_ic_ir ?? rolling.ic_ir ?? 0));
  return clamp(ir / 0.35 * 100);
}

function oosRobustness(bundle = {}) {
  const purged = bundle.purged_cv || {};
  const overfit = bundle.overfit || {};
  const robustness = bundle.robustness || {};
  let score = purged.usable && Number.isFinite(Number(purged.mean_test_ic))
    ? clamp(Math.abs(Number(purged.mean_test_ic)) / 0.05 * 100)
    : 50;
  if (overfit.usable && overfit.warning) {
    score -= overfit.warning === "ic_sign_flip_out_of_sample" ? 45 : 25;
  }
  if (robustness.usable && robustness.verdict) {
    const stable = require("./robustness").isStableVerdict(robustness.verdict);
    if (!stable) score -= 25;
  }
  return clamp(score);
}

function uniqueness(bundle = {}) {
  const pairs = bundle.feature_correlation?.high_pairs;
  if (!Array.isArray(pairs) || !pairs.length) return 80;
  const maxCorr = Math.max(...pairs.map((row) => Math.abs(Number(row.corr ?? row.pearson ?? row.r ?? 0))));
  return clamp((1 - maxCorr) / 0.4 * 100);
}

function dataQualityScore(dataQuality) {
  const value = Number(dataQuality?.score ?? dataQuality ?? 70);
  return Number.isFinite(value) ? clamp(value) : 50;
}

function buildResearchConfidence(bundle = {}, factorAcceptance = {}, dataQuality = null) {
  const gate = factorAcceptance.hard_reject
    ? "hard_reject"
    : factorAcceptance.soft_reject
      ? "soft_reject"
      : "accept";
  const components = {
    predictive_strength: round(predictiveStrength(bundle)),
    temporal_stability: round(temporalStability(bundle)),
    oos_robustness: round(oosRobustness(bundle)),
    uniqueness: round(uniqueness(bundle)),
    data_quality: round(dataQualityScore(dataQuality))
  };
  const weights = {
    predictive_strength: 0.25,
    temporal_stability: 0.2,
    oos_robustness: 0.25,
    uniqueness: 0.1,
    data_quality: 0.2
  };
  let score = Object.entries(weights).reduce((sum, [key, weight]) => sum + components[key] * weight, 0);
  if (gate === "hard_reject") score = Math.min(score, 20);
  if (gate === "soft_reject") score = Math.min(score, 60);
  const reasons = [...new Set([
    ...(factorAcceptance.hard_rejection_reasons || []),
    ...(factorAcceptance.soft_reject_reasons || []),
    ...(dataQuality?.issues || [])
  ])];
  return {
    gate,
    score: round(clamp(score)),
    ...components,
    reasons,
    methodology: "single_pass_independent_evidence_v1"
  };
}

module.exports = { buildResearchConfidence };
