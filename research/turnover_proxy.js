const { mean, round } = require("./utils");

/**
 * Mean absolute day-over-day change in factor (research turnover proxy).
 */
function factorTurnoverProxy(factorValues) {
  const diffs = [];
  for (let i = 1; i < factorValues.length; i += 1) {
    const a = factorValues[i];
    const b = factorValues[i - 1];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    diffs.push(Math.abs(a - b));
  }
  if (!diffs.length) {
    return { usable: false, reason: "no_valid_changes" };
  }
  const avgAbs = mean(diffs);
  let label = "moderate";
  if (avgAbs > 0.35) label = "high_churn";
  else if (avgAbs < 0.05) label = "low_churn";
  return {
    usable: true,
    mean_abs_daily_change: round(avgAbs, 6),
    n_steps: diffs.length,
    churn_label: label
  };
}

module.exports = {
  factorTurnoverProxy
};
