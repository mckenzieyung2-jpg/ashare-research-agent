/**
 * research_quality_score: 0-100 composite research credibility score.
 */
const config = require("../config.json");
const { debugAlphaResearch } = require("./debug_log");

function round(v, d = 2) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(d));
}

function clamp01(x) {
  return Math.min(1, Math.max(0, x));
}

function resolveScoreWeights(overrides = {}) {
  const cfg = config.research_quality_score || {};
  return {
    data_quality: Number(overrides.data_quality ?? cfg.data_quality ?? 25),
    ic_stability: Number(overrides.ic_stability ?? cfg.ic_stability ?? 25),
    decay: Number(overrides.decay ?? cfg.decay ?? 20),
    overfit: Number(overrides.overfit ?? cfg.overfit ?? 20),
    sample_size: Number(overrides.sample_size ?? cfg.sample_size ?? 10),
    min_samples_full: Number(overrides.min_samples_full ?? cfg.min_samples_full ?? 60)
  };
}

function scoreDataQuality(dataQuality) {
  const score = Number(dataQuality?.score ?? dataQuality ?? 70);
  if (!Number.isFinite(score)) return 50;
  return clamp01(score / 100) * 100;
}

function scoreIcStability(bundle, gate) {
  const rolling = bundle?.rolling_ic;
  if (rolling && rolling.usable) {
    const ir = Math.abs(Number(rolling.rank_ic_ir ?? rolling.ic_ir ?? 0));
    return clamp01(ir / 0.35) * 100;
  }
  const diag = bundle?.factor_diagnostics;
  if (diag && diag.usable && diag.rank_ic != null) {
    return clamp01(Math.abs(diag.rank_ic) / 0.06) * 100;
  }
  if (gate && gate.confidence_level === "high") return 85;
  if (gate && gate.confidence_level === "medium") return 60;
  return 35;
}

function scoreDecay(bundle) {
  const decay = bundle?.decay;
  if (!decay) return 55;
  if (decay.interpretation === "stable") return 90;
  if (decay.interpretation === "strengthening_with_horizon") return 75;
  if (decay.interpretation === "decaying_with_horizon") {
    const slope = Number(decay.decay_slope ?? 0);
    return round(Math.max(20, 70 + slope * 5000), 2);
  }
  return 45;
}

function scoreOverfit(bundle) {
  const overfit = bundle?.overfit;
  const purged = bundle?.purged_cv;
  let score = 80;
  if (overfit && overfit.usable && overfit.warning) {
    if (overfit.warning === "ic_sign_flip_out_of_sample") score -= 45;
    else if (overfit.warning === "train_much_stronger_than_test_abs_ic") score -= 30;
  }
  if (purged && purged.usable && purged.mean_test_ic != null) {
    score += clamp01(Math.abs(purged.mean_test_ic) / 0.05) * 15;
  }
  const robust = bundle?.robustness;
  if (robust && robust.usable && !require("./robustness").isStableVerdict(robust.verdict)) score -= 25;
  return clamp01(score / 100) * 100;
}

function scoreSampleSize(bundle, weights) {
  const n = Number(bundle?.factor_diagnostics?.sample_size ?? 0);
  if (n <= 0) return 20;
  return clamp01(n / weights.min_samples_full) * 100;
}

function computeResearchQualityScore(bundle = {}, gate = null, dataQuality = null, options = {}) {
  const weights = resolveScoreWeights(options);
  const totalW = weights.data_quality + weights.ic_stability + weights.decay +
    weights.overfit + weights.sample_size;

  const components = {
    data_quality: round(scoreDataQuality(dataQuality), 2),
    ic_stability: round(scoreIcStability(bundle, gate), 2),
    decay: round(scoreDecay(bundle), 2),
    overfit: round(scoreOverfit(bundle), 2),
    sample_size: round(scoreSampleSize(bundle, weights), 2)
  };

  const raw =
    (components.data_quality * weights.data_quality +
      components.ic_stability * weights.ic_stability +
      components.decay * weights.decay +
      components.overfit * weights.overfit +
      components.sample_size * weights.sample_size) / totalW;

  let score = round(raw, 2);
  if (gate && gate.hard_reject) score = round(Math.min(score, 35), 2);
  else if (gate && gate.soft_reject) score = round(Math.min(score, 55), 2);

  if (gate && (gate.hard_reject || gate.soft_reject)) {
    debugAlphaResearch({
      hypothesisId: "H1_cap_order",
      location: "research_quality_score.js:gate_cap",
      message: "research quality gate cap applied",
      data: { hard_reject: gate.hard_reject, soft_reject: gate.soft_reject, raw, capped: score }
    });
  }

  return {
    score,
    components,
    weights,
    gate_adjusted: Boolean(gate && (gate.hard_reject || gate.soft_reject))
  };
}

module.exports = {
  resolveScoreWeights,
  computeResearchQualityScore
};
