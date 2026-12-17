const config = require("./config.json");
const { resolveSymbolData } = require("./data_provider");
const { ema, macd, rollingStddev } = require("./indicators");

function confidenceLevel(score) {
  if (score >= 75) return "high";
  if (score >= 55) return "medium";
  return "low";
}

function scoreFromTanh(normalizedInput, center = 0, halfRange = 1) {
  return center + halfRange * Math.tanh(normalizedInput);
}

function safeNum(v, digits = 4) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(digits));
}

function buildDailyReturns(closes) {
  const returns = new Array(Math.max(0, closes.length - 1));
  for (let i = 1; i < closes.length; i += 1) {
    const prev = closes[i - 1];
    returns[i - 1] = prev > 0 ? (closes[i] - prev) / prev : 0;
  }
  return returns;
}

function assessAdaptiveVolatility(rollingVolSeries) {
  const cfg = config.signal_engine?.volatility || {};
  const lookback = Number(cfg.baseline_lookback ?? 60);
  const ratioThreshold = Number(cfg.ratio_threshold ?? 1.8);
  const zThreshold = Number(cfg.zscore_threshold ?? 1.5);
  const volWindow = Number(cfg.rolling_window ?? 20);

  const lastIdx = rollingVolSeries.length - 1;
  const current = lastIdx >= 0 ? rollingVolSeries[lastIdx] : null;
  const baseline = [];
  for (let i = 0; i < lastIdx; i += 1) {
    if (Number.isFinite(rollingVolSeries[i])) baseline.push(rollingVolSeries[i]);
  }
  const sample = baseline.slice(-lookback);

  if (!Number.isFinite(current) || sample.length < 10) {
    return {
      vol: Number.isFinite(current) ? current : null,
      abnormal: false,
      mean: null,
      ratio: null,
      zScore: null,
      vol_window: volWindow,
      ready: Number.isFinite(current)
    };
  }

  const mean = sample.reduce((a, b) => a + b, 0) / sample.length;
  const variance = sample.reduce((acc, x) => acc + (x - mean) ** 2, 0) / sample.length;
  const std = Math.sqrt(Math.max(variance, 0)) || 1e-9;
  const ratio = mean > 0 ? current / mean : null;
  const zScore = (current - mean) / std;
  const abnormal =
    (ratio != null && ratio >= ratioThreshold) || (Number.isFinite(zScore) && zScore >= zThreshold);

  return { vol: current, abnormal, mean, ratio, zScore, vol_window: volWindow, ready: true };
}

function buildConfidence({ action, score, volAdaptive, qualityScore, resonanceCount, factors, indicatorValidity }) {
  const qualityAnchor = Number.isFinite(qualityScore) ? qualityScore : 50;
  factors.push(`data_quality=${Math.round(qualityAnchor)}`);
  factors.push(`indicator_validity=${Math.round((indicatorValidity ?? 0) * 100)}`);

  const resonanceNorm = Math.max(-1, Math.min(1, resonanceCount / 3));
  const resonanceDelta = scoreFromTanh(resonanceNorm, 0, 14);
  if (Math.abs(resonanceCount) >= 2) {
    factors.push(
      resonanceCount > 0 ? "indicator_resonance_bullish" : "indicator_resonance_bearish"
    );
  } else if (Math.abs(resonanceCount) === 1) {
    factors.push("indicator_partial_resonance");
  }

  let volPenalty = 0;
  if (volAdaptive?.abnormal) {
    const z = Number.isFinite(volAdaptive.zScore) ? volAdaptive.zScore : 1.5;
    volPenalty = scoreFromTanh(z / 2, 0, 16);
    factors.push(
      `adaptive_vol_penalty ratio=${volAdaptive.ratio != null ? volAdaptive.ratio.toFixed(2) : "n/a"} z=${volAdaptive.zScore != null ? volAdaptive.zScore.toFixed(2) : "n/a"}`
    );
  } else if (volAdaptive?.ratio != null && volAdaptive.ratio <= 1.2) {
    factors.push("volatility_within_normal_band");
  }

  const actionStrength = action === "HOLD" ? 0 : Math.abs(score) / 2;
  const actionDelta = scoreFromTanh(actionStrength, 0, 10);

  let confScore = qualityAnchor * 0.58 + resonanceDelta + actionDelta - volPenalty;
  if (indicatorValidity != null && indicatorValidity < 1) {
    confScore *= indicatorValidity;
  }
  if (action === "HOLD") confScore = Math.min(confScore, 65);
  const rounded = Math.max(0, Math.min(100, Math.round(confScore)));
  return { score: rounded, level: confidenceLevel(rounded), factors };
}

function getSignalFromBars(bars, source = "unknown", options = {}) {
  if (!bars || bars.length < 30) {
    return {
      action: "HOLD",
      source,
      reasons: ["Insufficient data for indicators"],
      indicators: {},
      confidence: { score: 0, level: "low", factors: ["insufficient_data", "indicator_validity=0"] }
    };
  }

  const closes = bars.map((b) => b.close);
  const len = closes.length;
  const lastIdx = len - 1;

  const ema5Series = ema(closes, 5);
  const ema20Series = ema(closes, 20);
  const { diff: macdDiffSeries, dea: macdDeaSeries, hist: macdHistSeries } = macd(closes);

  const returns = buildDailyReturns(closes);
  const volWindow = Number(config.signal_engine?.volatility?.rolling_window ?? 20);
  const rollingVolSeries = rollingStddev(returns, volWindow);
  const volAdaptive = assessAdaptiveVolatility(rollingVolSeries);

  const ema5 = ema5Series[lastIdx];
  const ema20 = ema20Series[lastIdx];
  const macdDiff = macdDiffSeries[lastIdx];
  const macdDea = macdDeaSeries[lastIdx];
  const macdHist = macdHistSeries[lastIdx];
  const lastClose = closes[lastIdx];
  const vol = volAdaptive.vol;

  const coreFinite = [ema5, ema20, macdDiff, macdDea, macdHist, vol, lastClose].every(Number.isFinite);
  if (!coreFinite) {
    return {
      action: "HOLD",
      source,
      reasons: ["indicator_not_ready"],
      indicators: {},
      confidence: { score: 0, level: "low", factors: ["indicator_not_ready", "indicator_validity=0"] }
    };
  }

  const reasons = [];
  let score = 0;

  if (ema5 > ema20) {
    reasons.push("EMA5 above EMA20 (short trend stronger)");
    score += 1;
  } else {
    reasons.push("EMA5 below EMA20 (short trend weaker)");
    score -= 1;
  }

  if (macdDiff > macdDea && macdHist > 0) {
    reasons.push("MACD bullish (DIF above DEA, histogram positive)");
    score += 1;
  } else if (macdDiff < macdDea && macdHist < 0) {
    reasons.push("MACD bearish (DIF below DEA, histogram negative)");
    score -= 1;
  } else {
    reasons.push("MACD neutral");
  }

  if (volAdaptive.abnormal) {
    reasons.push(
      `Volatility abnormally high (${Number(vol).toFixed(4)} vs baseline ${volAdaptive.mean != null ? volAdaptive.mean.toFixed(4) : "n/a"})`
    );
    score -= 1;
  } else {
    reasons.push(`Volatility within adaptive band (${Number(vol).toFixed(4)})`);
  }

  let action = "HOLD";
  if (score >= 2) action = "BUY";
  if (score <= -2) action = "SELL";

  const qualityScore = options.qualityScore ?? options.quality?.score ?? null;
  const factors = [];
  const indicatorValidity = volAdaptive.ready === false ? 0.5 : 1;
  const confidence = buildConfidence({
    action,
    score,
    volAdaptive,
    qualityScore,
    resonanceCount: score,
    factors,
    indicatorValidity
  });

  return {
    action,
    source,
    reasons,
    indicators: {
      lastClose: safeNum(lastClose, 4),
      ema5: safeNum(ema5, 4),
      ema20: safeNum(ema20, 4),
      macd: {
        dif: safeNum(macdDiff, 4),
        dea: safeNum(macdDea, 4),
        hist: safeNum(macdHist, 4)
      },
      volatility: safeNum(vol, 6),
      volatility_baseline_mean: safeNum(volAdaptive.mean, 6),
      volatility_ratio: safeNum(volAdaptive.ratio, 4),
      volatility_zscore: safeNum(volAdaptive.zScore, 4),
      volatility_abnormal: volAdaptive.abnormal === true,
      indicator_validity: indicatorValidity
    },
    confidence
  };
}

function getSignalFromCache(cache, endIndex, source = "unknown", options = {}) {
  if (!cache || endIndex < 29 || endIndex >= cache.length) {
    return {
      action: "HOLD",
      source,
      reasons: ["Insufficient data for indicators"],
      indicators: {},
      confidence: { score: 0, level: "low", factors: ["insufficient_data", "indicator_validity=0"] }
    };
  }
  const ema5 = cache.ema5[endIndex];
  const ema20 = cache.ema20[endIndex];
  const macdDiff = cache.macd.diff[endIndex];
  const macdDea = cache.macd.dea[endIndex];
  const macdHist = cache.macd_histogram[endIndex];
  const lastClose = cache.closes[endIndex];
  const vol = cache.rollingVol[endIndex + 1] ?? cache.rollingVol[endIndex];

  const coreFinite = [ema5, ema20, macdDiff, macdDea, macdHist, lastClose].every(Number.isFinite);
  if (!coreFinite) {
    return {
      action: "HOLD",
      source,
      reasons: ["indicator_not_ready"],
      indicators: {},
      confidence: { score: 0, level: "low", factors: ["indicator_not_ready", "indicator_validity=0"] }
    };
  }

  const volAdaptive = { vol, abnormal: false, mean: null, ratio: null, zScore: null, ready: Number.isFinite(vol) };
  const reasons = [];
  let score = 0;
  if (ema5 > ema20) {
    reasons.push("EMA5 above EMA20 (short trend stronger)");
    score += 1;
  } else {
    reasons.push("EMA5 below EMA20 (short trend weaker)");
    score -= 1;
  }
  if (macdDiff > macdDea && macdHist > 0) {
    reasons.push("MACD bullish (DIF above DEA, histogram positive)");
    score += 1;
  } else if (macdDiff < macdDea && macdHist < 0) {
    reasons.push("MACD bearish (DIF below DEA, histogram negative)");
    score -= 1;
  } else {
    reasons.push("MACD neutral");
  }
  reasons.push(`Volatility within adaptive band (${Number(vol || 0).toFixed(4)})`);

  let action = "HOLD";
  if (score >= 2) action = "BUY";
  if (score <= -2) action = "SELL";

  const qualityScore = options.qualityScore ?? options.quality?.score ?? null;
  const factors = [];
  const confidence = buildConfidence({
    action,
    score,
    volAdaptive,
    qualityScore,
    resonanceCount: score,
    factors,
    indicatorValidity: 1
  });

  return { action, source, reasons, indicators: { lastClose: safeNum(lastClose, 4), ema5, ema20 }, confidence };
}

function getSignal(symbol) {
  const { bars, source, quality } = resolveSymbolData(symbol, 80, { useCase: "signal" });
  return getSignalFromBars(bars, source, { quality });
}

module.exports = {
  getSignal,
  getSignalFromBars,
  getSignalFromCache,
  buildConfidence,
  assessAdaptiveVolatility,
  buildDailyReturns,
  safeNum
};
