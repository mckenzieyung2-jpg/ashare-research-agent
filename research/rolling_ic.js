/**
 * Rolling time-series IC and information ratio proxy (mean/ std of rolling window ICs).
 */
const { alignFactorToForwardReturns, corr, rank, mean, std, round } = require("./utils");
const { resolveAlphaResearchConfig } = require("./config_resolve");

function rollingIcForWindow(x, y, window, options = {}) {
  if (x.length < window + 10) {
    return {
      usable: false,
      reason: "insufficient_series_for_rolling_ic",
      n: x.length,
      window
    };
  }
  const series = [];
  for (let end = window; end <= x.length; end += 1) {
    const xs = x.slice(end - window, end);
    const ys = y.slice(end - window, end);
    const ic = corr(xs, ys);
    const ric = corr(rank(xs), rank(ys));
    series.push({
      end_index: end - 1,
      ic: round(ic, 6),
      rank_ic: round(ric, 6)
    });
  }
  const icVals = series.map((s) => s.ic).filter((v) => Number.isFinite(v));
  const ricVals = series.map((s) => s.rank_ic).filter((v) => Number.isFinite(v));
  const icStd = std(icVals);
  const ricStd = std(ricVals);
  const posFrac = icVals.length ? icVals.filter((v) => v > 0).length / icVals.length : null;

  return {
    usable: true,
    window,
    n_points: series.length,
    series: options.include_series ? series : series.slice(-5),
    series_tail_omitted: !options.include_series && series.length > 5,
    ic_mean: icVals.length ? round(mean(icVals), 6) : null,
    ic_std: icVals.length ? round(icStd, 6) : null,
    ic_ir: icStd > 1e-12 ? round(mean(icVals) / icStd, 6) : null,
    rank_ic_mean: ricVals.length ? round(mean(ricVals), 6) : null,
    rank_ic_std: ricVals.length ? round(ricStd, 6) : null,
    rank_ic_ir: ricStd > 1e-12 ? round(mean(ricVals) / ricStd, 6) : null,
    positive_ic_fraction: posFrac === null ? null : round(posFrac, 4)
  };
}

/**
 * @returns rolling IC profile; supports multi-window via options.windows or legacy options.window.
 */
function rollingIcProfile(bars, factorValues, options = {}) {
  const cfg = resolveAlphaResearchConfig(options.config || {});
  const horizon = Number(options.forward_horizon || 5);
  const defaultWindows = cfg.rolling_ic_windows || [20, 40, 60];
  const windows = Array.isArray(options.windows) && options.windows.length
    ? options.windows.map((w) => Number(w)).filter((w) => Number.isFinite(w) && w >= 5)
    : options.window != null
      ? [Number(options.window)]
      : defaultWindows;
  const primaryWindow = Number(options.window || windows[0] || cfg.rolling_ic_window || 20);
  const alignOpts = {
    winsorize: cfg.winsorize_enabled && options.winsorize !== false,
    winsorize_lower_pct: cfg.winsorize_lower_pct,
    winsorize_upper_pct: cfg.winsorize_upper_pct
  };
  const { x, y } = alignFactorToForwardReturns(bars, factorValues, horizon, alignOpts);

  const byWindow = {};
  for (const w of windows) {
    byWindow[w] = rollingIcForWindow(x, y, w, { include_series: options.include_series === true });
  }

  const primary = byWindow[primaryWindow] || byWindow[windows[0]];
  if (!primary || !primary.usable) {
    return {
      usable: false,
      reason: primary?.reason || "insufficient_series_for_rolling_ic",
      n: x.length,
      window: primaryWindow,
      windows,
      by_window: byWindow
    };
  }

  return {
    usable: true,
    window: primaryWindow,
    windows,
    forward_horizon: horizon,
    n_aligned: x.length,
    by_window: byWindow,
    series: primary.series,
    series_tail_omitted: primary.series_tail_omitted,
    n_points: primary.n_points,
    ic_mean: primary.ic_mean,
    ic_std: primary.ic_std,
    ic_ir: primary.ic_ir,
    rank_ic_mean: primary.rank_ic_mean,
    rank_ic_std: primary.rank_ic_std,
    rank_ic_ir: primary.rank_ic_ir,
    positive_ic_fraction: primary.positive_ic_fraction,
    winsorized: alignOpts.winsorize
  };
}

module.exports = {
  rollingIcProfile,
  rollingIcForWindow
};
