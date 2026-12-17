const config = require("../config.json");

/**
 * Align alpha-research wording with backtest walk-forward config (no extra simulation).
 */
function walkforwardNarrative() {
  const wf = config.walkforward || {};
  const enabled = wf.enabled !== false;
  return {
    walkforward_enabled: enabled,
    train_days: Number(wf.train_days || 120),
    test_days: Number(wf.test_days || 30),
    step_days: Number(wf.step_days || 30),
    note: enabled
      ? "Backtest walk-forward uses rolling train/test windows; alpha train/test split is a simpler single-cut analogue with embargo — compare horizons qualitatively, not numerically 1:1."
      : "Walk-forward disabled in config; alpha train/test split is still a single-cut diagnostic only."
  };
}

module.exports = {
  walkforwardNarrative
};
