/**
 * factor_acceptance_gate: unified pass/fail from alpha-research diagnostics.
 * Hard reject = data/trust failures; soft reject = near-miss research quality issues.
 */
const config = require("../config.json");

function round(v, d = 4) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(d));
}

function resolveGateConfig(overrides = {}) {
  const cfg = config.factor_acceptance_gate || {};
  return {
    enabled: cfg.enabled !== false,
    min_samples: Number(overrides.min_samples ?? cfg.min_samples ?? 30),
    min_rank_ic: Number(overrides.min_rank_ic ?? cfg.min_rank_ic ?? 0.02),
    min_ic_ir: Number(overrides.min_ic_ir ?? cfg.min_ic_ir ?? 0.15),
    min_purged_cv_test_ic: Number(overrides.min_purged_cv_test_ic ?? cfg.min_purged_cv_test_ic ?? 0.01),
    reject_weak_factor_health: cfg.reject_weak_factor_health !== false,
    reject_on_overfit_warning: cfg.reject_on_overfit_warning !== false,
    reject_unstable_robustness: cfg.reject_unstable_robustness !== false,
    max_feature_correlation: Number(overrides.max_feature_correlation ?? cfg.max_feature_correlation ?? 0.75),
    soft_reject_weight: Number(overrides.soft_reject_weight ?? cfg.soft_reject_weight ?? 0.5),
    decay_slope_reject: Number(overrides.decay_slope_reject ?? cfg.decay_slope_reject ?? -0.002),
    default_horizon: Number(overrides.default_horizon ?? cfg.default_horizon ?? 5),
    near_miss_rank_ic_ratio: Number(overrides.near_miss_rank_ic_ratio ?? cfg.near_miss_rank_ic_ratio ?? 0.5)
  };
}

function pickUsableHorizon(decay, diag, cfg) {
  const defaultH = cfg.default_horizon;
  if (!decay || !Array.isArray(decay.horizons) || !decay.horizons.length) {
    return defaultH;
  }
  const ranked = decay.horizons
    .filter((r) => r.rank_ic != null && Number.isFinite(r.rank_ic))
    .sort((a, b) => Math.abs(b.rank_ic) - Math.abs(a.rank_ic));
  if (!ranked.length) return defaultH;
  const best = ranked[0];
  if (decay.interpretation === "decaying_with_horizon" && decay.decay_slope != null) {
    const short = decay.horizons.find((r) => r.horizon <= defaultH && Math.abs(r.rank_ic || 0) >= cfg.min_rank_ic);
    return short ? short.horizon : Math.min(best.horizon, defaultH);
  }
  return best.horizon <= 20 ? best.horizon : defaultH;
}

function isSoftRobustnessVerdict(verdict) {
  return verdict === "unstable_segment" || verdict === "unstable_sign";
}

function isSevereOverfitWarning(warning, diag) {
  if (!warning) return false;
  if (warning === "ic_sign_flip_out_of_sample") {
    const health = diag?.factor_health;
    return health === "weak" || health === "unknown";
  }
  if (warning === "train_much_stronger_than_test_abs_ic") return true;
  return false;
}

function evaluateFactorAcceptance(input = {}, options = {}) {
  const cfg = resolveGateConfig(options);
  const hardReasons = [];
  const softReasons = [];
  let decayWarning = false;

  if (!cfg.enabled) {
    return {
      accepted: true,
      hard_reject: false,
      soft_reject: false,
      rejection_reasons: [],
      hard_rejection_reasons: [],
      soft_reject_reasons: [],
      confidence_level: "medium",
      usable_horizon: cfg.default_horizon,
      decay_warning: false,
      factor_health_weight_override: null
    };
  }

  const diag = input.factor_diagnostics || input.diagnostics || input.diag || null;
  const rolling = input.rolling_ic || null;
  const robustness = input.robustness || null;
  const overfit = input.overfit || null;
  const purged = input.purged_cv || null;
  const decay = input.decay || null;
  const featureCorrelation = input.feature_correlation || null;
  const factorName = input.factor_name || "primary";

  if (!diag || diag.enabled === false) {
    hardReasons.push("factor_diagnostics_disabled_or_missing");
  } else if (diag.usable === false) {
    hardReasons.push(diag.reason || "factor_diagnostics_not_usable");
  } else {
    const sampleSize = Number(diag.sample_size || 0);
    if (sampleSize < cfg.min_samples) {
      hardReasons.push(`insufficient_samples:${sampleSize}<${cfg.min_samples}`);
    }
    const rankIc = Math.abs(Number(diag.rank_ic || 0));
    if (rankIc < cfg.min_rank_ic) {
      const nearMiss = rankIc >= cfg.min_rank_ic * cfg.near_miss_rank_ic_ratio;
      const msg = `rank_ic_below_min:${round(rankIc, 4)}<${cfg.min_rank_ic}`;
      if (nearMiss) softReasons.push(msg);
      else hardReasons.push(msg);
    }
    if (cfg.reject_weak_factor_health && diag.factor_health === "weak") {
      softReasons.push("factor_health_weak");
    }
  }

  if (rolling && rolling.usable) {
    const ir = rolling.rank_ic_ir != null ? rolling.rank_ic_ir : rolling.ic_ir;
    if (Number.isFinite(ir) && Math.abs(ir) < cfg.min_ic_ir) {
      softReasons.push(`rolling_ic_ir_below_min:${round(ir, 4)}`);
    }
  }

  if (cfg.reject_unstable_robustness && robustness && robustness.usable) {
    const stable = require("./robustness").isStableVerdict(robustness.verdict);
    if (!stable) {
      const verdict = robustness.verdict || "unstable";
      if (isSoftRobustnessVerdict(verdict)) {
        softReasons.push(`robustness_${verdict}`);
      } else {
        hardReasons.push(`robustness_${verdict}`);
      }
    }
  }

  if (cfg.reject_on_overfit_warning && overfit && overfit.usable && overfit.warning) {
    if (isSevereOverfitWarning(overfit.warning, diag)) {
      hardReasons.push(`overfit_${overfit.warning}`);
    } else {
      softReasons.push(`overfit_${overfit.warning}`);
    }
  }

  if (purged && purged.usable && purged.mean_test_ic != null) {
    if (Math.abs(purged.mean_test_ic) < cfg.min_purged_cv_test_ic) {
      softReasons.push(`purged_cv_mean_test_ic_low:${purged.mean_test_ic}`);
    }
  }

  if (decay && decay.interpretation === "decaying_with_horizon") {
    decayWarning = true;
    if (decay.decay_slope != null && decay.decay_slope < cfg.decay_slope_reject) {
      softReasons.push(`alpha_decay_slope:${decay.decay_slope}`);
    }
  }

  if (featureCorrelation && Array.isArray(featureCorrelation.high_pairs)) {
    for (const pair of featureCorrelation.high_pairs) {
      const r = Math.abs(Number(pair.corr ?? pair.pearson ?? pair.r ?? 0));
      const partner =
        pair.a === factorName ? pair.b :
        pair.b === factorName ? pair.a :
        null;
      if (partner && r > cfg.max_feature_correlation) {
        hardReasons.push(`collinear_with_${partner}:${round(r, 3)}`);
      }
    }
  }

  const hardReject = hardReasons.length > 0;
  const softReject = !hardReject && softReasons.length > 0;
  const accepted = !hardReject && !softReject;

  let confidenceLevel = "low";
  if (accepted && diag && diag.factor_health === "strong") confidenceLevel = "high";
  else if (accepted || (softReject && diag && diag.factor_health === "good")) confidenceLevel = "medium";

  let weightOverride = null;
  if (hardReject) weightOverride = 0;
  else if (softReject) weightOverride = cfg.soft_reject_weight;
  else if (diag) {
    weightOverride =
      diag.factor_health === "strong" ? 1.06 :
      diag.factor_health === "good" ? 1.02 :
      diag.factor_health === "weak" ? 0.95 : 1.0;
  }

  const usableHorizon = pickUsableHorizon(decay, diag, cfg);

  return {
    accepted,
    hard_reject: hardReject,
    soft_reject: softReject,
    rejection_reasons: [...hardReasons, ...(softReject ? softReasons : [])],
    hard_rejection_reasons: hardReasons,
    soft_reject_reasons: softReject ? softReasons : [],
    confidence_level: confidenceLevel,
    usable_horizon: usableHorizon,
    decay_warning: decayWarning,
    factor_health_weight_override: weightOverride
  };
}

module.exports = {
  resolveGateConfig,
  evaluateFactorAcceptance
};
