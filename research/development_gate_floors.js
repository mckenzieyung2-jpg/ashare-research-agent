/**
 * Absolute development floors shared by evaluateFeatureSet and model competition.
 * These are independent of the sealed protocol's primary_promotion_gate numbers.
 */
const DEVELOPMENT_ABSOLUTE_FLOORS = {
  min_valid_folds: 3,
  min_mean_daily_rank_ic: 0.03,
  min_median_fold_rank_ic: 0.02,
  min_worst_fold_rank_ic: -0.03,
  min_positive_fold_ratio: 0.6,
  min_mean_executable_excess: 0,
  min_positive_executable_excess_fold_ratio: 0.6
};

function evaluateDevelopmentAbsoluteFloors(summary = {}) {
  const floors = DEVELOPMENT_ABSOLUTE_FLOORS;
  const checks = {
    enough_folds: Number(summary.valid_fold_count) >= floors.min_valid_folds,
    mean_rank_ic: Number(summary.mean_daily_rank_ic) >= floors.min_mean_daily_rank_ic,
    median_rank_ic: Number(summary.median_fold_rank_ic) >= floors.min_median_fold_rank_ic,
    worst_fold_floor: Number(summary.worst_fold_rank_ic) >= floors.min_worst_fold_rank_ic,
    positive_fold_coverage: Number(summary.positive_fold_ratio) >= floors.min_positive_fold_ratio,
    executable_excess:
      !Number.isFinite(Number(summary.mean_executable_excess)) &&
      !Number.isFinite(Number(summary.mean_executable_cumulative_excess))
        ? true
        : Number(summary.mean_executable_excess ?? summary.mean_executable_cumulative_excess) >
          floors.min_mean_executable_excess
  };
  const execCoverage = summary.positive_executable_excess_fold_ratio;
  if (Object.prototype.hasOwnProperty.call(summary, "positive_executable_excess_fold_ratio")) {
    checks.executable_fold_coverage =
      Number(execCoverage) >= floors.min_positive_executable_excess_fold_ratio;
  }
  return {
    passed: Object.values(checks).every(Boolean),
    checks,
    floors
  };
}

module.exports = {
  DEVELOPMENT_ABSOLUTE_FLOORS,
  evaluateDevelopmentAbsoluteFloors
};
