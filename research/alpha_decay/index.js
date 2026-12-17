/**
 * alpha_decay: IC vs forward horizon — signal decay profile + multiple-testing note.
 */
const { icByHorizons } = require("../factor_lab");
const { round, mean } = require("../utils");
const { resolveAlphaResearchConfig } = require("../config_resolve");

function multipleTestingMeta(rows, familyAlpha = 0.05) {
  const m = rows.length;
  if (!m) {
    return { n_horizons: 0, bonferroni_alpha_per_horizon: null, flags: [] };
  }
  const bonf = familyAlpha / m;
  const maxAbsRankIc = Math.max(...rows.map((r) => Math.abs(Number(r.rank_ic) || 0)));
  const maxAbsIc = Math.max(...rows.map((r) => Math.abs(Number(r.ic) || 0)));
  const manyModerateRankIc = rows.filter((r) => Math.abs(Number(r.rank_ic) || 0) > 0.04).length;
  const flags = [];
  if (m >= 4 && manyModerateRankIc >= 3) {
    flags.push("several_horizons_show_moderate_rank_ic_exploratory");
  }
  if (maxAbsRankIc > 0.12 && m >= 5) {
    flags.push("strong_rank_ic_with_many_horizons_tested");
  }
  if (maxAbsIc * m > 0.35) {
    flags.push("large_max_abs_ic_relative_to_horizon_count");
  }
  return {
    n_horizons: m,
    family_alpha: familyAlpha,
    bonferroni_alpha_per_horizon: round(bonf, 6),
    max_abs_ic: round(maxAbsIc, 6),
    max_abs_rank_ic: round(maxAbsRankIc, 6),
    horizons_with_rank_ic_gt_0_04: manyModerateRankIc,
    flags
  };
}

/**
 * @returns { horizons, decay_slope, interpretation, multiple_testing }
 */
function decayProfile(bars, factorValues, horizons = [1, 2, 3, 5, 10, 20], options = {}) {
  const cfg = resolveAlphaResearchConfig(options.config || {});
  const familyAlpha = Number(options.multiple_testing_alpha ?? cfg.multiple_testing_alpha ?? 0.05);
  const icOpts = {
    winsorize: cfg.winsorize_enabled && options.winsorize !== false,
    winsorize_lower_pct: cfg.winsorize_lower_pct,
    winsorize_upper_pct: cfg.winsorize_upper_pct
  };
  const rows = icByHorizons(bars, factorValues, horizons, icOpts).filter((r) => r.ic !== null);
  if (rows.length < 2) {
    return {
      horizons: rows,
      decay_slope: null,
      interpretation: "insufficient_horizons",
      multiple_testing: multipleTestingMeta(rows, familyAlpha)
    };
  }
  const hs = rows.map((r) => r.horizon);
  const ics = rows.map((r) => Math.abs(r.ic));
  const n = hs.length;
  const mx = mean(hs);
  const my = mean(ics);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    num += (hs[i] - mx) * (ics[i] - my);
    den += (hs[i] - mx) ** 2;
  }
  const slope = den > 0 ? num / den : null;
  let interpretation = "stable";
  if (slope !== null && slope < -0.001) interpretation = "decaying_with_horizon";
  else if (slope !== null && slope > 0.001) interpretation = "strengthening_with_horizon";

  return {
    horizons: rows,
    decay_slope: slope === null ? null : round(slope, 6),
    interpretation,
    multiple_testing: multipleTestingMeta(rows, familyAlpha),
    winsorized: icOpts.winsorize
  };
}

module.exports = {
  decayProfile,
  icByHorizons
};
