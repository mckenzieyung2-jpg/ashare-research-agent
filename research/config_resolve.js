const config = require("../config.json");

function resolveAlphaResearchConfig(overrides = {}) {
  const ar = { ...(config.alpha_research || {}), ...overrides };
  return {
    winsorize_enabled: ar.winsorize_enabled !== false,
    winsorize_lower_pct: Number(ar.winsorize_lower_pct ?? 0.01),
    winsorize_upper_pct: Number(ar.winsorize_upper_pct ?? 0.99),
    multiple_testing_alpha: Number(ar.multiple_testing_alpha ?? 0.05),
    purged_cv_folds: Math.max(2, Math.min(8, Number(ar.purged_cv_folds ?? 3))),
    min_fold_train: Number(ar.min_fold_train ?? 15),
    min_fold_test: Number(ar.min_fold_test ?? 10),
    rolling_ic_window: Number(ar.rolling_ic_window ?? 20),
    rolling_ic_windows: Array.isArray(ar.rolling_ic_windows)
      ? ar.rolling_ic_windows
      : [20, 40, 60],
    ...overrides
  };
}

module.exports = {
  resolveAlphaResearchConfig
};
