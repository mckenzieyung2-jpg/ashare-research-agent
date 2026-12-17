/**
 * Factor orientation: auto-select momentum / inverted / reversal when Rank IC is negative.
 */
const { diagnoseBarsFactor } = require("../factor_diagnostics");
const { buildScannerStyleTechnicalFactorInput, reversalFactor5d } = require("./factor_lab");
const { purgedCvIcSummary, trainTestIcGap } = require("./overfit_checks");
const { debugAlphaResearch } = require("./debug_log");

function resolveOrientationConfig(configRoot = {}) {
  const cfg = configRoot.factor_orientation || {};
  return {
    mode: String(cfg.mode || "auto").toLowerCase(),
    invert_threshold: Number(cfg.invert_threshold ?? 0.03),
    min_rank_ic_target: Number(cfg.min_rank_ic_target ?? 0.05),
    prefer_positive_ic: cfg.prefer_positive_ic !== false,
    check_oos_stability: cfg.check_oos_stability !== false
  };
}

function scaleSeries(values, multiplier) {
  if (multiplier === 1) return values;
  return (values || []).map((v) => (v == null || !Number.isFinite(v) ? null : v * multiplier));
}

function diagnoseRankIc(bars, factorValues, horizon, extra = {}) {
  return diagnoseBarsFactor(bars, factorValues, {
    forward_horizon_days: horizon,
    ...extra
  });
}

function buildOrientationCandidates(bars, rawMomentum) {
  return [
    { name: "momentum", values: rawMomentum, multiplier: 1, inverted: false },
    {
      name: "momentum_inverted",
      values: scaleSeries(rawMomentum, -1),
      multiplier: -1,
      inverted: true
    },
    { name: "reversal_5d", values: reversalFactor5d(bars), multiplier: 1, inverted: false }
  ];
}

function scoreCandidate(diag, cfg) {
  if (!diag?.usable || diag.rank_ic == null || !Number.isFinite(diag.rank_ic)) return -Infinity;
  const ric = diag.rank_ic;
  if (cfg.prefer_positive_ic && ric > 0) return ric + 0.001;
  return ric;
}

function assessOrientationStability(bars, candidate, horizon, configRoot, cfg) {
  if (!cfg.check_oos_stability || !candidate) {
    return { orientation_unstable: false, oos_rank_ic: null };
  }
  const needsOos = candidate.inverted === true || candidate.name === "reversal_5d";
  if (!needsOos) {
    return { orientation_unstable: false, oos_rank_ic: null };
  }
  const purged = purgedCvIcSummary(bars, candidate.values, {
    forward_horizon: horizon,
    config: configRoot
  });
  const walk = trainTestIcGap(bars, candidate.values, {
    forward_horizon: horizon,
    config: configRoot
  });
  const oosRankIc =
    purged.usable && purged.mean_test_rank_ic != null
      ? purged.mean_test_rank_ic
      : walk.usable
        ? walk.test?.rank_ic
        : null;
  const orientation_unstable = oosRankIc != null && oosRankIc < 0;
  return {
    orientation_unstable,
    oos_rank_ic: oosRankIc,
    purged_cv: purged.usable ? { mean_test_rank_ic: purged.mean_test_rank_ic } : null,
    walk_forward: walk.usable ? { test_rank_ic: walk.test?.rank_ic } : null
  };
}

function alternateOrientationAllowed(candidate, rawDiag, cfg, bars, horizon, configRoot) {
  if (!candidate || candidate.name === "momentum") return true;
  const rawAbs = Math.abs(Number(rawDiag?.rank_ic ?? 0));
  if (rawAbs >= cfg.invert_threshold) return true;
  if (!cfg.check_oos_stability) return false;
  const stability = assessOrientationStability(bars, candidate, horizon, configRoot, cfg);
  return stability.orientation_unstable === false;
}

function pickCandidate(candidates, bars, horizon, cfg, rawDiag, configRoot) {
  let best = null;
  let bestScore = -Infinity;
  for (const c of candidates) {
    if (!alternateOrientationAllowed(c, rawDiag, cfg, bars, horizon, configRoot)) {
      debugAlphaResearch({
        hypothesisId: "H4_orientation_threshold",
        location: "factor_orientation.js:pickCandidate",
        message: "alternate orientation blocked by invert_threshold",
        data: {
          candidate: c.name,
          raw_rank_ic: rawDiag?.rank_ic ?? null,
          invert_threshold: cfg.invert_threshold
        }
      });
      continue;
    }
    const diag = diagnoseRankIc(bars, c.values, horizon);
    const score = scoreCandidate(diag, cfg);
    if (score > bestScore) {
      bestScore = score;
      best = { ...c, diagnostics: diag, rank_ic: diag.rank_ic };
    }
  }
  if (!best) {
    return {
      oriented_values: candidates[0].values,
      selected: candidates[0].name,
      mode: "fallback_momentum",
      multiplier: 1,
      inverted: false,
      rank_ic_raw: rawDiag?.rank_ic ?? null,
      rank_ic: rawDiag?.rank_ic ?? null,
      factor_health: rawDiag?.factor_health ?? "weak",
      diagnostics: rawDiag,
      orientation_unstable: false
    };
  }
  const stability = assessOrientationStability(bars, best, horizon, configRoot, cfg);
  return {
    oriented_values: best.values,
    selected: best.name,
    mode: best.inverted ? "inverted" : best.name,
    multiplier: best.multiplier,
    inverted: best.inverted === true,
    rank_ic_raw: rawDiag?.rank_ic ?? null,
    rank_ic: best.rank_ic,
    factor_health: best.diagnostics?.factor_health ?? "weak",
    diagnostics: best.diagnostics,
    auto_selected: true,
    ...stability
  };
}

function lastOrientedSignal(values) {
  if (!Array.isArray(values)) return null;
  for (let i = values.length - 1; i >= 0; i -= 1) {
    const v = values[i];
    if (v != null && Number.isFinite(v)) return v;
  }
  return null;
}

/**
 * Resolve oriented factor series for IC diagnostics and downstream signals.
 * @returns {{ oriented_values, rank_ic_raw, rank_ic, mode, selected, inverted, multiplier, ic_context, orientation_unstable? }}
 */
function resolveFactorOrientation(bars, rawFactorValues, options = {}) {
  const configRoot = options.config || {};
  const cfg = resolveOrientationConfig(configRoot);
  const horizon = Number(options.forward_horizon || 5);
  const rawMomentum = rawFactorValues || buildScannerStyleTechnicalFactorInput(bars);
  const rawDiag = diagnoseRankIc(bars, rawMomentum, horizon, options.factor_diag || {});
  const candidates = buildOrientationCandidates(bars, rawMomentum);

  if (cfg.mode === "normal") {
    return {
      oriented_values: rawMomentum,
      selected: "momentum",
      mode: "normal",
      multiplier: 1,
      inverted: false,
      rank_ic_raw: rawDiag.rank_ic,
      rank_ic: rawDiag.rank_ic,
      factor_health: rawDiag.factor_health,
      diagnostics: rawDiag,
      orientation_unstable: false,
      oriented_signal: lastOrientedSignal(rawMomentum),
      ic_context: { rank_ic: rawDiag.rank_ic, rank_ic_raw: rawDiag.rank_ic, orientation_mode: "normal" }
    };
  }

  if (cfg.mode === "inverted") {
    const inverted = scaleSeries(rawMomentum, -1);
    const invDiag = diagnoseRankIc(bars, inverted, horizon, options.factor_diag || {});
    const invCandidate = { name: "momentum_inverted", values: inverted, inverted: true };
    const stability = assessOrientationStability(bars, invCandidate, horizon, configRoot, cfg);
    return {
      oriented_values: inverted,
      selected: "momentum_inverted",
      mode: "inverted",
      multiplier: -1,
      inverted: true,
      rank_ic_raw: rawDiag.rank_ic,
      rank_ic: invDiag.rank_ic,
      factor_health: invDiag.factor_health,
      diagnostics: invDiag,
      oriented_signal: lastOrientedSignal(inverted),
      ...stability,
      ic_context: {
        rank_ic: invDiag.rank_ic,
        rank_ic_raw: rawDiag.rank_ic,
        orientation_mode: "inverted",
        orientation_unstable: stability.orientation_unstable
      }
    };
  }

  const picked = pickCandidate(candidates, bars, horizon, cfg, rawDiag, configRoot);
  return {
    ...picked,
    oriented_signal: lastOrientedSignal(picked.oriented_values),
    ic_context: {
      rank_ic: picked.rank_ic,
      rank_ic_raw: picked.rank_ic_raw,
      orientation_mode: "auto",
      selected: picked.selected,
      min_rank_ic_target: cfg.min_rank_ic_target,
      invert_threshold: cfg.invert_threshold,
      orientation_unstable: picked.orientation_unstable === true
    }
  };
}

function applyIcWeightAdjustmentForConfig(baseWeights, icContext, configRoot) {
  const { applyIcWeightAdjustment } = require("./ic_weight_adjustment");
  return applyIcWeightAdjustment(baseWeights, icContext, configRoot);
}

module.exports = {
  resolveOrientationConfig,
  resolveFactorOrientation,
  applyIcWeightAdjustment: applyIcWeightAdjustmentForConfig,
  buildOrientationCandidates,
  lastOrientedSignal,
  assessOrientationStability
};
