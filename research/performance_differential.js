"use strict";

function buildPerformanceDifferential({ gabriella, external = null, tolerances = {} }) {
  const fields = ["total_return", "max_drawdown", "trade_count", "cost_total", "ending_equity"];
  const comparisons = {};
  for (const field of fields) {
    const left = Number(gabriella?.metrics?.[field] ?? gabriella?.[field]);
    const right = Number(external?.metrics?.[field] ?? external?.[field]);
    const tolerance = Number(tolerances[field] ?? (field === "trade_count" ? 0 : 1e-8));
    comparisons[field] = {
      gabriella: Number.isFinite(left) ? left : null,
      external: Number.isFinite(right) ? right : null,
      tolerance,
      comparable: Number.isFinite(left) && Number.isFinite(right),
      within_tolerance: Number.isFinite(left) && Number.isFinite(right)
        ? Math.abs(left - right) <= tolerance
        : null
    };
  }
  return {
    schema: "backtest_performance_differential.v1",
    generated_at: new Date().toISOString(),
    research_only: true,
    gabriella_runtime_ms: gabriella?.runtime_ms ?? null,
    gabriella_peak_memory_bytes: gabriella?.peak_memory_bytes ?? null,
    manifoldbt_shadow: external
      ? { available: true, runtime_dependency: false, runtime_ms: external.runtime_ms ?? null, peak_memory_bytes: external.peak_memory_bytes ?? null }
      : { available: false, runtime_dependency: false, reason: "offline_manifoldbt_result_not_provided" },
    comparisons,
    all_comparable_metrics_match: external
      ? Object.values(comparisons).filter((row) => row.comparable).every((row) => row.within_tolerance)
      : null,
    execution_semantics_authority: "Gabriella_A_share_engine"
  };
}

module.exports = { buildPerformanceDifferential };
