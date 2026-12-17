"use strict";

const { buildSeriesFromBars, mean, std, rank, corr, round } = require("./utils");
const { factorTurnoverProxy } = require("./turnover_proxy");

function availability(available, reason = null) {
  return { available: Boolean(available), reason: available ? null : reason || "unavailable" };
}

function quantileRows(x, y, bucketCount = 5) {
  if (x.length < bucketCount * 4) return [];
  const ordered = x.map((value, index) => ({ value, ret: y[index] }))
    .sort((a, b) => a.value - b.value || a.ret - b.ret);
  const rows = [];
  for (let bucket = 0; bucket < bucketCount; bucket += 1) {
    const start = Math.floor((bucket * ordered.length) / bucketCount);
    const end = Math.floor(((bucket + 1) * ordered.length) / bucketCount);
    const sample = ordered.slice(start, end);
    rows.push({
      quantile: bucket + 1,
      sample_size: sample.length,
      mean_forward_return: sample.length ? round(mean(sample.map((row) => row.ret)), 8) : null
    });
  }
  return rows;
}

function rollingSeries(x, y, dates, window = 20) {
  if (x.length < window + 5) return [];
  const rows = [];
  for (let end = window; end <= x.length; end += 1) {
    const xs = x.slice(end - window, end);
    const ys = y.slice(end - window, end);
    rows.push({
      date: dates[end - 1] || null,
      ic: round(corr(xs, ys), 6),
      rank_ic: round(corr(rank(xs), rank(ys)), 6)
    });
  }
  return rows;
}

function halfLife(decay) {
  const rows = (decay?.horizons || []).filter((row) => Number.isFinite(Number(row.rank_ic)));
  if (rows.length < 2) return null;
  const first = Math.abs(Number(rows[0].rank_ic));
  if (!(first > 0)) return null;
  const hit = rows.find((row) => Math.abs(Number(row.rank_ic)) <= first * 0.5);
  return hit ? Number(hit.horizon) : null;
}

function outlierCount(values) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (sorted.length < 8) return 0;
  const at = (q) => sorted[Math.floor((sorted.length - 1) * q)];
  const q1 = at(0.25);
  const q3 = at(0.75);
  const iqr = q3 - q1;
  return sorted.filter((value) => value < q1 - 1.5 * iqr || value > q3 + 1.5 * iqr).length;
}

function crossSectionalOracleMetrics(rows, quantileCount = 5) {
  const byDate = new Map();
  for (const row of rows || []) {
    if (!row?.date || !Number.isFinite(Number(row.factor)) || !Number.isFinite(Number(row.forward_return))) continue;
    if (!byDate.has(row.date)) byDate.set(row.date, []);
    byDate.get(row.date).push({ ...row, factor: Number(row.factor), forward_return: Number(row.forward_return) });
  }
  const dailyRankIC = [];
  const quantileValues = Array.from({ length: quantileCount }, () => []);
  for (const [date, sample] of [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (sample.length < 2) continue;
    dailyRankIC.push({ date, rank_ic: round(corr(rank(sample.map((row) => row.factor)), rank(sample.map((row) => row.forward_return))), 12) });
    const ordered = sample.slice().sort((a, b) => a.factor - b.factor || String(a.symbol).localeCompare(String(b.symbol)));
    ordered.forEach((row, index) => {
      const bucket = Math.min(quantileCount - 1, Math.floor((index * quantileCount) / ordered.length));
      quantileValues[bucket].push(row.forward_return);
    });
  }
  return {
    daily_rank_ic: dailyRankIC,
    mean_rank_ic: dailyRankIC.length ? round(mean(dailyRankIC.map((row) => row.rank_ic)), 12) : null,
    mean_return_by_quantile: quantileValues.map((values, index) => ({
      quantile: index + 1,
      mean_forward_return: values.length ? round(mean(values), 12) : null,
      sample_size: values.length
    }))
  };
}

function buildFactorTearsheet({ bars, factorValues, bundle, acceptance, factorStyle, forwardHorizon = 5, costBps = 10, regimeStratification = null }) {
  const series = buildSeriesFromBars(bars, factorValues, forwardHorizon);
  const quantiles = quantileRows(series.x, series.y);
  const rolling = rollingSeries(series.x, series.y, series.dates, 20);
  const quantileReturns = quantiles.map((row) => row.mean_forward_return).filter(Number.isFinite);
  const longShort = quantileReturns.length >= 2
    ? quantileReturns.at(-1) - quantileReturns[0]
    : null;
  const turnover = factorTurnoverProxy(factorValues);
  const costRate = Number(costBps) / 10_000;
  const stressedSpread = Number.isFinite(longShort) ? longShort - 2 * costRate : null;
  const rollingRank = rolling.map((row) => row.rank_ic).filter(Number.isFinite);
  const rollingStd = std(rollingRank);
  const missingFactorCount = (factorValues || []).filter((value) => !Number.isFinite(value)).length;
  const diag = bundle?.factor_diagnostics || {};
  const decay = bundle?.decay || null;
  const decayHalfLife = halfLife(decay);
  const reasons = acceptance?.hard_rejection_reasons || acceptance?.soft_reject_reasons || [];

  return {
    schema: "factor_tearsheet.v1",
    research_only: true,
    methodology: "single_symbol_temporal_factor_diagnostics",
    factor_style: factorStyle || "scanner",
    forward_horizon_days: forwardHorizon,
    gate: {
      accepted: acceptance?.accepted === true,
      hard_reject: acceptance?.hard_reject === true,
      soft_reject: acceptance?.soft_reject === true,
      confidence_level: acceptance?.confidence_level || "low",
      reasons
    },
    coverage: {
      bar_count: (bars || []).length,
      aligned_sample_count: series.x.length,
      missing_factor_count: missingFactorCount,
      missing_factor_ratio: (factorValues || []).length
        ? round(missingFactorCount / factorValues.length, 6)
        : null,
      factor_outlier_count_iqr: outlierCount(series.x)
    },
    information_coefficient: {
      ic: diag.ic ?? null,
      rank_ic: diag.rank_ic ?? null,
      rolling_rank_ic_mean: rollingRank.length ? round(mean(rollingRank), 6) : null,
      rolling_rank_ic_std: rollingRank.length ? round(rollingStd, 6) : null,
      rolling_rank_ic_ir: rollingStd > 1e-12 ? round(mean(rollingRank) / rollingStd, 6) : null,
      series: rolling,
      availability: availability(rolling.length > 0, "insufficient_samples_for_rolling_ic")
    },
    quantile_returns: {
      method: "temporal_observation_quantiles",
      rows: quantiles,
      monotonicity_rank_correlation: quantileReturns.length >= 2
        ? round(corr(rank(quantileReturns.map((_, index) => index + 1)), rank(quantileReturns)), 6)
        : null,
      long_short_spread: Number.isFinite(longShort) ? round(longShort, 8) : null,
      availability: availability(quantiles.length > 0, "insufficient_samples_for_quantiles")
    },
    turnover_and_cost: {
      factor_turnover_proxy: turnover,
      cost_stress_bps_per_side: Number(costBps),
      cost_stressed_long_short_spread: Number.isFinite(stressedSpread) ? round(stressedSpread, 8) : null,
      interpretation: "Factor churn and two-sided cost stress are diagnostics, not realized portfolio turnover."
    },
    decay: {
      horizons: decay?.horizons || [],
      decay_slope: decay?.decay_slope ?? null,
      interpretation: decay?.interpretation || "unavailable",
      half_life_days: decayHalfLife,
      half_life_availability: availability(decayHalfLife != null, "half_life_not_reached_or_insufficient_horizons")
    },
    stratification: {
      industry: { ...availability(false, "cross_section_required"), rows: [] },
      market_cap: { ...availability(false, "cross_section_required"), rows: [] },
      regime: Array.isArray(regimeStratification) && regimeStratification.length
        ? { ...availability(true), rows: regimeStratification }
        : { ...availability(false, "regime_labeled_samples_not_available"), rows: [] }
    },
    provenance: {
      calculation_owner: "Gabriella",
      external_validation_role: "offline_oracle_only",
      alphalens_runtime_dependency: false
    }
  };
}

function compactFactorTearsheet(tearsheet) {
  if (!tearsheet) return null;
  return {
    schema: tearsheet.schema,
    gate: tearsheet.gate,
    coverage: tearsheet.coverage,
    information_coefficient: {
      rank_ic: tearsheet.information_coefficient?.rank_ic ?? null,
      rolling_rank_ic_ir: tearsheet.information_coefficient?.rolling_rank_ic_ir ?? null,
      availability: tearsheet.information_coefficient?.availability
    },
    quantile_returns: {
      monotonicity_rank_correlation: tearsheet.quantile_returns?.monotonicity_rank_correlation ?? null,
      long_short_spread: tearsheet.quantile_returns?.long_short_spread ?? null,
      availability: tearsheet.quantile_returns?.availability
    },
    decay: {
      half_life_days: tearsheet.decay?.half_life_days ?? null,
      interpretation: tearsheet.decay?.interpretation,
      half_life_availability: tearsheet.decay?.half_life_availability
    }
  };
}

function buildUnavailableFactorTearsheet(reason, options = {}) {
  const availabilityRow = availability(false, reason || "unavailable");
  return {
    schema: "factor_tearsheet.v1",
    research_only: true,
    methodology: "single_symbol_temporal_factor_diagnostics",
    factor_style: options.factor_style || "unknown",
    forward_horizon_days: options.forward_horizon_days ?? null,
    gate: {
      accepted: false,
      hard_reject: true,
      soft_reject: false,
      confidence_level: "low",
      reasons: [reason || "unavailable"]
    },
    coverage: {
      bar_count: options.bar_count ?? null,
      aligned_sample_count: 0,
      missing_factor_count: null,
      missing_factor_ratio: null,
      factor_outlier_count_iqr: null
    },
    information_coefficient: {
      ic: null, rank_ic: null, rolling_rank_ic_mean: null,
      rolling_rank_ic_std: null, rolling_rank_ic_ir: null,
      series: [], availability: availabilityRow
    },
    quantile_returns: {
      method: "temporal_observation_quantiles", rows: [],
      monotonicity_rank_correlation: null, long_short_spread: null,
      availability: availabilityRow
    },
    turnover_and_cost: {
      factor_turnover_proxy: { usable: false, reason: reason || "unavailable" },
      cost_stress_bps_per_side: null,
      cost_stressed_long_short_spread: null,
      interpretation: "No cost evidence is available because factor diagnostics did not run."
    },
    decay: {
      horizons: [], decay_slope: null, interpretation: "unavailable",
      half_life_days: null, half_life_availability: availabilityRow
    },
    stratification: {
      industry: { ...availability(false, "cross_section_required"), rows: [] },
      market_cap: { ...availability(false, "cross_section_required"), rows: [] },
      regime: { ...availability(false, "regime_labeled_samples_not_available"), rows: [] }
    },
    provenance: {
      calculation_owner: "Gabriella", external_validation_role: "offline_oracle_only",
      alphalens_runtime_dependency: false
    }
  };
}

module.exports = {
  buildFactorTearsheet,
  buildUnavailableFactorTearsheet,
  compactFactorTearsheet,
  quantileRows,
  rollingSeries,
  availability,
  crossSectionalOracleMetrics
};
