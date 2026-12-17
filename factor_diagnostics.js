const config = require("./config.json");
const {
  mean,
  std,
  corr,
  rank,
  round,
  buildSeriesFromBars
} = require("./research/utils");

function resolveFactorConfig() {
  const cfg = config.factor_diagnostics || {};
  return {
    enabled: cfg.enabled !== false,
    lookback_windows: Number(cfg.lookback_windows || 80),
    forward_horizon_days: Number(cfg.forward_horizon_days || 5),
    min_samples: Number(cfg.min_samples || 20),
    ic_good_threshold: Number(cfg.ic_good_threshold || 0.03),
    ic_strong_threshold: Number(cfg.ic_strong_threshold || 0.06),
    winsorize_enabled: cfg.winsorize_enabled === true,
    winsorize_lower_pct: Number(cfg.winsorize_lower_pct ?? 0.01),
    winsorize_upper_pct: Number(cfg.winsorize_upper_pct ?? 0.99)
  };
}

function splitLongShortMeans(x, y) {
  const avgX = mean(x);
  let longSum = 0;
  let longN = 0;
  let shortSum = 0;
  let shortN = 0;

  for (let i = 0; i < x.length; i += 1) {
    if (x[i] >= avgX) {
      longSum += y[i];
      longN += 1;
    } else {
      shortSum += y[i];
      shortN += 1;
    }
  }

  return {
    avgX,
    longMean: longN > 0 ? longSum / longN : null,
    shortMean: shortN > 0 ? shortSum / shortN : null,
    longN,
    shortN
  };
}

function diagnoseFactorSeries(x, y, cfg, seriesMeta = {}) {
  if (x.length < cfg.min_samples) {
    console.warn(
      `[factor_diagnostics] insufficient_samples: n=${x.length}, min=${cfg.min_samples}`
    );
    return {
      enabled: true,
      usable: false,
      reason: "insufficient_samples",
      sample_size: x.length
    };
  }

  const ic = corr(x, y);
  const rankIc = corr(rank(x), rank(y));

  if (!Number.isFinite(ic) || Math.abs(ic) < 1e-12) {
    console.warn("[factor_diagnostics] singular_ic: Pearson IC near zero or undefined");
  }

  const { longMean, shortMean, longN, shortN } = splitLongShortMeans(x, y);
  if (longN === 0 || shortN === 0) {
    console.warn(
      `[factor_diagnostics] degenerate_long_short_split: long=${longN}, short=${shortN}`
    );
    return {
      enabled: true,
      usable: false,
      reason: "degenerate_long_short_split",
      sample_size: x.length,
      ic: round(ic, 6),
      rank_ic: round(rankIc, 6)
    };
  }

  const rawSpread = longMean - shortMean;
  const spread = ic < 0 ? -rawSpread : rawSpread;
  const vol = std(y);
  if (!(vol > 1e-12)) {
    console.warn("[factor_diagnostics] singular_return_vol: forward-return std near zero");
  }
  const decay = vol > 1e-12 ? spread / vol : 0;

  const absRankIc = Math.abs(rankIc);
  let health = "weak";
  let health_basis = "rank_ic";
  if (rankIc >= cfg.ic_strong_threshold) health = "strong";
  else if (rankIc >= cfg.ic_good_threshold) health = "good";
  else if (rankIc <= -cfg.ic_strong_threshold) health = "inverted_strong";
  else if (rankIc <= -cfg.ic_good_threshold) health = "inverted";
  const pearsonAbsStrong = Math.abs(ic) >= cfg.ic_strong_threshold;
  const rankSignMismatch =
    Number.isFinite(ic) && Number.isFinite(rankIc) && ic !== 0 && rankIc !== 0 && Math.sign(ic) !== Math.sign(rankIc);

  return {
    enabled: true,
    usable: true,
    sample_size: x.length,
    forward_horizon_days: cfg.forward_horizon_days,
    winsorized: Boolean(seriesMeta.winsorized),
    ic: round(ic, 6),
    rank_ic: round(rankIc, 6),
    spread_return: round(spread, 6),
    raw_spread_return: round(rawSpread, 6),
    decay_score: round(decay, 6),
    factor_health: health,
    health_basis,
    rank_ic_abs: round(absRankIc, 6),
    pearson_abs_strong: pearsonAbsStrong,
    rank_sign_mismatch: rankSignMismatch
  };
}

function diagnoseBarsFactor(bars, factorValues, options = {}) {
  const cfg = { ...resolveFactorConfig(), ...options };
  if (!cfg.enabled) {
    return { enabled: false, reason: "factor_diagnostics_disabled" };
  }

  const clippedBars = (bars || []).slice(-cfg.lookback_windows);
  const clippedFactor = (factorValues || []).slice(-cfg.lookback_windows);
  const series = buildSeriesFromBars(clippedBars, clippedFactor, cfg.forward_horizon_days, {
    winsorize: cfg.winsorize_enabled,
    winsorize_lower_pct: cfg.winsorize_lower_pct,
    winsorize_upper_pct: cfg.winsorize_upper_pct
  });

  return diagnoseFactorSeries(series.x, series.y, cfg, series);
}

module.exports = {
  buildSeriesFromBars,
  diagnoseFactorSeries,
  diagnoseBarsFactor,
  resolveFactorConfig,
  neutralizeFactorSeries: require("./factor_neutralization").neutralizeFactorSeries
};