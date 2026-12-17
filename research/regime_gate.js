/**
 * regime_gate: composite trading regime labels, probabilistic regime, and scan/allocation weights.
 */
const config = require("../config.json");
const { summarizeRegimes } = require("./regime_detection");

const DEFAULT_STYLE_BENCHMARKS = [
  { symbol: "000300.SH", style: "large_cap", label: "CSI 300" },
  { symbol: "000905.SH", style: "mid_cap", label: "CSI 500" },
  { symbol: "399006.SZ", style: "growth", label: "ChiNext" }
];

function resolveStyleBenchmarks(overrides = {}) {
  const cfg = config.regime_gate || {};
  const raw = overrides.style_benchmarks ?? cfg.style_benchmarks ?? DEFAULT_STYLE_BENCHMARKS;
  if (!Array.isArray(raw) || !raw.length) return DEFAULT_STYLE_BENCHMARKS;
  return raw
    .map((row) => ({
      symbol: String(row.symbol || row).toUpperCase(),
      style: String(row.style || "main").toLowerCase(),
      label: row.label || row.symbol || row
    }))
    .filter((row) => row.symbol);
}

function resolveRegimeGateConfig(overrides = {}) {
  const cfg = config.regime_gate || {};
  return {
    trending_up_momentum_boost: Number(overrides.trending_up_momentum_boost ?? cfg.trending_up_momentum_boost ?? 1.05),
    sideways_mean_reversion_boost: Number(overrides.sideways_mean_reversion_boost ?? cfg.sideways_mean_reversion_boost ?? 1.04),
    high_vol_down_penalty: Number(overrides.high_vol_down_penalty ?? cfg.high_vol_down_penalty ?? 0.72),
    default_weight: Number(overrides.default_weight ?? cfg.default_weight ?? 1.0),
    backtest_size_multiplier: Number(overrides.backtest_size_multiplier ?? cfg.backtest_size_multiplier ?? 0.65),
    benchmark_symbol: overrides.benchmark_symbol ?? cfg.benchmark_symbol ?? "000300.SH",
    style_benchmarks: resolveStyleBenchmarks(overrides)
  };
}

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x));
}

function normalizeProbs(bull, sideways, highVol) {
  const sum = bull + sideways + highVol;
  if (sum <= 1e-12) return { bull_prob: 1 / 3, sideways_prob: 1 / 3, high_vol_prob: 1 / 3 };
  return {
    bull_prob: bull / sum,
    sideways_prob: sideways / sum,
    high_vol_prob: highVol / sum
  };
}

function resolveCompositeRegime(regimeSummary) {
  if (!regimeSummary || typeof regimeSummary !== "object") {
    return { regime: "unknown", volatility: null, trend: null };
  }
  const vol = regimeSummary.volatility?.regime || "unknown";
  const trend = regimeSummary.trend?.regime || "unknown";

  let composite = "sideways";
  if (vol === "high_vol" && (trend === "bear" || trend === "neutral")) {
    composite = "high_vol_down";
  } else if (trend === "bull" && vol !== "high_vol") {
    composite = "trending_up";
  } else if (trend === "neutral" || vol === "low_vol") {
    composite = "sideways";
  } else if (trend === "bear" && vol !== "high_vol") {
    composite = "high_vol_down";
  }

  return {
    regime: composite,
    volatility: regimeSummary.volatility,
    trend: regimeSummary.trend,
    as_of_date: regimeSummary.as_of_date || null
  };
}

function resolveProbabilisticRegime(regimeSummary) {
  const hard = resolveCompositeRegime(regimeSummary);
  if (hard.regime === "unknown") {
    return {
      ...hard,
      bull_prob: 1 / 3,
      sideways_prob: 1 / 3,
      high_vol_prob: 1 / 3,
      weighting_mode: "uniform_fallback"
    };
  }

  const spread = Number(hard.trend?.spread_pct ?? 0) / 100;
  const volRatio = Number(hard.volatility?.vol_ratio ?? 1);
  const volZ = Number(hard.volatility?.zscore ?? 0);

  const bullScore = sigmoid(spread * 25);
  const bearScore = sigmoid(-spread * 25);
  const highVolScore = sigmoid((volRatio - 1.15) * 4 + volZ * 0.5);

  let bullRaw = bullScore * (1 - highVolScore * 0.85);
  let highVolRaw = highVolScore * (1 - bullScore * 0.5) * (0.6 + bearScore * 0.4);
  let sidewaysRaw = Math.max(0.05, 1 - bullRaw - highVolRaw);

  const probs = normalizeProbs(bullRaw, sidewaysRaw, highVolRaw);
  return {
    ...hard,
    ...probs,
    weighting_mode: "probabilistic"
  };
}

function resolveCompositeRegimeFromBars(bars) {
  const summary = summarizeRegimes(bars || []);
  if ((bars || []).length < 30) {
    return resolveProbabilisticRegime(summary);
  }
  return resolveProbabilisticRegime(summary);
}

function inferSignalType(options = {}) {
  const explicit = String(options.signal_type || options.factor_style || "").toLowerCase();
  if (explicit.includes("reversal") || explicit.includes("mean")) return "mean_reversion";
  if (explicit.includes("momentum") || explicit.includes("breakout") || explicit.includes("trend")) {
    return "momentum";
  }
  if (options.candidate === "mean_reversion" || options.candidate === "reversal") return "mean_reversion";
  if (options.candidate === "momentum" || options.candidate === "breakout") return "momentum";
  return "momentum";
}

function hardRegimeWeight(regime, signalType, cfg) {
  if (regime === "trending_up") {
    return signalType === "momentum" ? cfg.trending_up_momentum_boost : cfg.default_weight;
  }
  if (regime === "sideways") {
    return signalType === "mean_reversion" ? cfg.sideways_mean_reversion_boost : cfg.default_weight;
  }
  if (regime === "high_vol_down") {
    return cfg.high_vol_down_penalty;
  }
  return cfg.default_weight;
}

function regimeWeight(compositeRegime, options = {}) {
  const cfg = resolveRegimeGateConfig(options);
  const signalType = inferSignalType(options);
  const wrapped =
    compositeRegime && typeof compositeRegime === "object" && compositeRegime.overall
      ? compositeRegime
      : null;
  const resolved = wrapped ? wrapped.overall : compositeRegime;
  const source = wrapped?.regime_source || resolved?.regime_source || null;
  if (source === "unavailable" || (wrapped && Number(wrapped.overall?.benchmark_count || 0) === 0)) {
    return 1;
  }

  if (resolved && typeof resolved === "object" && Number.isFinite(resolved.bull_prob)) {
    const wBull = hardRegimeWeight("trending_up", signalType, cfg);
    const wSideways = hardRegimeWeight("sideways", signalType, cfg);
    const wHighVol = hardRegimeWeight("high_vol_down", signalType, cfg);
    return (
      resolved.bull_prob * wBull +
      resolved.sideways_prob * wSideways +
      resolved.high_vol_prob * wHighVol
    );
  }

  const regime = typeof resolved === "string" ? resolved : resolved?.regime;
  return hardRegimeWeight(regime, signalType, cfg);
}

function regimeScanHints(compositeRegime) {
  const wrapped =
    compositeRegime && typeof compositeRegime === "object" && compositeRegime.overall
      ? compositeRegime
      : null;
  const resolved = wrapped ? wrapped.overall : compositeRegime;
  const regime = typeof resolved === "string" ? resolved : resolved?.regime;
  const hints = [];
  const source = wrapped?.regime_source || resolved?.regime_source || null;
  if (source === "unavailable") {
    hints.push("Index benchmarks unavailable");
    const reasons = resolved?.unavailable_reasons || [];
    for (const reason of reasons) hints.push(String(reason));
    hints.push("regime_weight neutralised to 1");
  } else if (source === "real_index_partial") {
    hints.push("Only part of the index benchmark set resolved");
  }
  if (regime === "trending_up") {
    hints.push("Regime trending_up: momentum/breakout signals favored; mean-reversion discounted.");
  } else if (regime === "sideways") {
    hints.push("Regime sideways: mean-reversion favored; chase momentum with caution.");
  } else if (regime === "high_vol_down") {
    hints.push("Regime high_vol_down: reduce BUY aggression, tighten risk reminders, smaller size.");
  } else if (source !== "unavailable") {
    hints.push("Regime unknown: use conservative sizing.");
  }
  if (resolved && Number.isFinite(resolved.bull_prob) && source !== "unavailable") {
    hints.push(
      `Regime probs: bull=${resolved.bull_prob.toFixed(2)} sideways=${resolved.sideways_prob.toFixed(2)} high_vol=${resolved.high_vol_prob.toFixed(2)}`
    );
  }
  return hints;
}

function shouldSuppressBuy(compositeRegime) {
  if (compositeRegime && Number.isFinite(compositeRegime.high_vol_prob)) {
    return compositeRegime.high_vol_prob >= 0.55;
  }
  const regime = typeof compositeRegime === "string" ? compositeRegime : compositeRegime?.regime;
  return regime === "high_vol_down";
}

function blendRegimeProbs(regimes) {
  const usable = (regimes || []).filter((r) => r && Number.isFinite(r.bull_prob));
  if (!usable.length) {
    return { bull_prob: 1 / 3, sideways_prob: 1 / 3, high_vol_prob: 1 / 3 };
  }
  let bull = 0;
  let sideways = 0;
  let highVol = 0;
  for (const r of usable) {
    bull += r.bull_prob;
    sideways += r.sideways_prob;
    highVol += r.high_vol_prob;
  }
  const n = usable.length;
  return normalizeProbs(bull / n, sideways / n, highVol / n);
}

function isResolvedBenchmark(entry) {
  if (!entry) return false;
  if (entry.source === "unavailable" || entry.unavailable_reason) return false;
  const regime = entry.regime?.regime || entry.regime;
  return regime && regime !== "unknown" && Number.isFinite(entry.regime?.bull_prob);
}

function resolveMultiBenchmarkRegime(benchmarkRegimes = []) {
  const list = Array.isArray(benchmarkRegimes) ? benchmarkRegimes : [];
  const resolved = list.filter(isResolvedBenchmark);
  const provenance = list.map((b) => ({
    symbol: b?.symbol || null,
    style: b?.style || null,
    label: b?.label || b?.symbol || null,
    source: b?.source || (isResolvedBenchmark(b) ? "unknown" : "unavailable"),
    unavailable_reason: b?.unavailable_reason || null,
    bar_count: b?.bar_count ?? null,
    latest_date: b?.latest_date ?? null,
    primary: Boolean(b?.primary)
  }));
  const styleRegimes = {};
  for (const entry of resolved) {
    if (!entry?.style || !entry?.regime) continue;
    styleRegimes[entry.style] = {
      symbol: entry.symbol,
      label: entry.label || entry.symbol,
      ...entry.regime
    };
  }

  let regime_source = "unavailable";
  let degraded = true;
  if (resolved.length && resolved.length === list.length && list.length > 0) {
    regime_source = "real_index";
    degraded = false;
  } else if (resolved.length > 0) {
    regime_source = "real_index_partial";
    degraded = true;
  }

  const unavailable_reasons = [
    ...new Set(list.map((b) => b?.unavailable_reason).filter(Boolean))
  ];
  const probs = blendRegimeProbs(resolved.map((b) => b.regime));
  const primary =
    resolved.find((b) => b.primary)?.regime || resolved[0]?.regime || { regime: "unknown" };
  let overallRegime = primary.regime || "unknown";
  if (!resolved.length) overallRegime = "unknown";
  else if (probs.high_vol_prob >= 0.45) overallRegime = "high_vol_down";
  else if (probs.bull_prob >= 0.5) overallRegime = "trending_up";
  else if (probs.sideways_prob >= 0.45) overallRegime = "sideways";

  return {
    regime_source,
    degraded,
    benchmark_provenance: provenance,
    overall: {
      regime: overallRegime,
      ...(resolved.length ? probs : { bull_prob: null, sideways_prob: null, high_vol_prob: null }),
      weighting_mode: resolved.length ? "multi_benchmark_blend" : "unavailable",
      benchmark_count: resolved.length,
      unavailable_reasons,
      regime_source
    },
    style_regimes: styleRegimes,
    benchmarks: list.map((b) => ({
      symbol: b.symbol,
      style: b.style,
      regime: b.regime?.regime || "unknown",
      bull_prob: b.regime?.bull_prob ?? null
    }))
  };
}

function inferRowStyle(item = {}) {
  const sector = String(item.sector || item.industry || "").toLowerCase();
  const name = String(item.name || "").toLowerCase();
  if (/芯片|半导体|软件|科技|电子|创业|成长/.test(name + sector)) return "growth";
  if (/银行|保险|石油|能源|茅台|消费|电力/.test(name + sector)) return "main";
  return "sme";
}

function resolveStyleRegimeMatch(item = {}, marketRegime = {}) {
  const style = inferRowStyle(item);
  const styleRegimes = marketRegime.style_regimes || {};
  const match = styleRegimes[style] || null;
  const overall = marketRegime.overall || marketRegime;
  return {
    inferred_style: style,
    matched_style: match ? style : null,
    style_regime: match?.regime || overall?.regime || "unknown",
    style_bull_prob: match?.bull_prob ?? overall?.bull_prob ?? null,
    aligns_with_overall:
      match?.regime && overall?.regime ? match.regime === overall.regime : null
  };
}

module.exports = {
  DEFAULT_STYLE_BENCHMARKS,
  resolveStyleBenchmarks,
  resolveRegimeGateConfig,
  resolveCompositeRegime,
  resolveProbabilisticRegime,
  resolveCompositeRegimeFromBars,
  resolveMultiBenchmarkRegime,
  resolveStyleRegimeMatch,
  inferRowStyle,
  regimeWeight,
  regimeScanHints,
  shouldSuppressBuy,
  inferSignalType,
  hardRegimeWeight
};
