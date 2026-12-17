/**
 * ML feature matrix builder — causal per-bar features + future_return_5d label.
 * Training policy: no static PE/PB backfill, no recent-news backfill for history.
 */
const config = require("../config.json");
const { ema, rsi, macd, atr, rollingStddev } = require("../indicators");
const factor_lab = require("./factor_lab");
const multimodal_alpha = require("./multimodal_alpha");
const regime_detection = require("./regime_detection");
const { resolveProbabilisticRegime } = require("./regime_gate");
const { fetchSymbolMeta } = require("../scanner_modes");

const ML_FEATURE_NAMES = [
  "ema_spread",
  "rsi",
  "macd_histogram",
  "price_to_ema20",
  "price_to_ema60",
  "ema20_slope_5",
  "ema60_slope_5",
  "ema_trend_age",
  "ema_cross_event",
  "rsi_centered",
  "rsi_overbought",
  "rsi_oversold",
  "macd_histogram_atr",
  "atr_pct",
  "volatility_20",
  "volume_ratio",
  "momentum_20",
  "sentiment_score",
  "multimodal_fused",
  "bull_prob",
  "sideways_prob",
  "high_vol_prob",
  "pe",
  "pb"
];

const LEGACY_V1_CORE_FEATURE_NAMES = [
  "ema_spread",
  "rsi",
  "macd_histogram",
  "atr_pct",
  "volatility_20",
  "volume_ratio",
  "momentum_20"
];

const CORE_FEATURE_NAMES = [
  "ema_spread",
  "price_to_ema20",
  "price_to_ema60",
  "ema20_slope_5",
  "ema60_slope_5",
  "ema_trend_age",
  "ema_cross_event",
  "rsi_centered",
  "rsi_overbought",
  "rsi_oversold",
  "macd_histogram_atr",
  "atr_pct",
  "volatility_20",
  "volume_ratio",
  "momentum_20"
];

const LEGACY_TECHNICAL_FEATURE_NAMES = ["rsi", "macd_histogram"];
const FEATURE_SCHEMA_VERSION = "ml_features.v2";
const VALIDATED_FEATURE_SCHEMA_VERSION = "ml_features.v1";
const TREND_AGE_CAP = 60;
const SLOPE_LOOKBACK = 5;

const REGIME_FEATURE_NAMES = ["bull_prob", "sideways_prob", "high_vol_prob"];
const FUNDAMENTAL_FEATURE_NAMES = ["pe", "pb"];
const SENTIMENT_FEATURE_NAMES = ["sentiment_score", "multimodal_fused"];

function resolveMlAlphaConfig(overrides = {}) {
  const base = config.ml_alpha || {};
  const o = overrides || {};
  return {
    forward_horizon: Number(o.forward_horizon ?? base.forward_horizon ?? 5),
    warmup_bars: Number(o.warmup_bars ?? base.warmup_bars ?? 80),
    regime_min_bars: Number(o.regime_min_bars ?? base.regime_min_bars ?? 60)
  };
}

function resolveV2FeatureParameters(overrides = {}) {
  const o = overrides.feature_parameters || overrides.featureParameters || overrides || {};
  const positiveInt = (value, fallback, minimum = 2) =>
    Math.max(minimum, Math.round(Number(value ?? fallback)));
  const emaFast = positiveInt(o.ema_fast_period, 20);
  const emaSlow = Math.max(emaFast + 5, positiveInt(o.ema_slow_period, 60));
  const macdFast = positiveInt(o.macd_fast_period, 12);
  const macdSlow = Math.max(macdFast + 2, positiveInt(o.macd_slow_period, 26));
  return {
    ema_fast_period: emaFast,
    ema_slow_period: emaSlow,
    slope_lookback: positiveInt(o.slope_lookback, SLOPE_LOOKBACK, 1),
    trend_age_cap: positiveInt(o.trend_age_cap, TREND_AGE_CAP, 5),
    rsi_period: positiveInt(o.rsi_period, 14),
    atr_period: positiveInt(o.atr_period, 14),
    macd_fast_period: macdFast,
    macd_slow_period: macdSlow,
    macd_signal_period: positiveInt(o.macd_signal_period, 9),
    volatility_period: positiveInt(o.volatility_period, 20, 5),
    volume_lookback: positiveInt(o.volume_lookback, 20, 5),
    momentum_period: positiveInt(o.momentum_period, 20, 5)
  };
}

function resolveMlTrainingPolicy(overrides = {}) {
  const base = config.ml_alpha || {};
  const o = overrides || {};
  const useFundamentals =
    o.historical_training_use_fundamentals === true || base.historical_training_use_fundamentals === true;
  const useSentiment =
    o.historical_training_use_sentiment === true || base.historical_training_use_sentiment === true;
  return {
    historical_training_use_fundamentals: useFundamentals,
    historical_training_use_sentiment: useSentiment,
    feature_schema_version:
      o.feature_schema_version === FEATURE_SCHEMA_VERSION || base.feature_schema_version === FEATURE_SCHEMA_VERSION
        ? FEATURE_SCHEMA_VERSION
        : VALIDATED_FEATURE_SCHEMA_VERSION,
    // Explicit guard: static current-value fundamentals are never allowed in history.
    allow_static_fundamentals_backfill: false
  };
}

function resolveTrainingFeatureNames(policy = {}) {
  const core =
    policy.feature_schema_version === FEATURE_SCHEMA_VERSION
      ? CORE_FEATURE_NAMES
      : LEGACY_V1_CORE_FEATURE_NAMES;
  const names = [...core, ...REGIME_FEATURE_NAMES];
  if (policy.historical_training_use_sentiment === true) {
    names.push("sentiment_score", "multimodal_fused");
  } else {
    // Technical-only fused score (no text arm) is still a valid training feature.
    names.push("multimodal_fused");
  }
  if (policy.historical_training_use_fundamentals === true) {
    names.push(...FUNDAMENTAL_FEATURE_NAMES);
  }
  return names;
}

function buildRegimeProbSeriesLegacy(bars, minBars = 60) {
  const n = bars.length;
  const bull = new Array(n).fill(1 / 3);
  const sideways = new Array(n).fill(1 / 3);
  const highVol = new Array(n).fill(1 / 3);
  for (let i = minBars; i < n; i += 1) {
    const slice = bars.slice(0, i + 1);
    const summary = regime_detection.summarizeRegimes(slice);
    const prob = resolveProbabilisticRegime(summary);
    bull[i] = prob.bull_prob;
    sideways[i] = prob.sideways_prob;
    highVol[i] = prob.high_vol_prob;
  }
  return { bull_prob: bull, sideways_prob: sideways, high_vol_prob: highVol };
}

function createRegimeFeatureCache() {
  return new WeakMap();
}

function buildRegimeProbSeries(bars, minBars = 60, cache = null) {
  const normalizedMinBars = Math.max(0, Number(minBars));
  const cachedByMinBars = cache?.get?.(bars);
  if (cachedByMinBars?.has(normalizedMinBars)) {
    return cachedByMinBars.get(normalizedMinBars);
  }

  const n = bars.length;
  const bull = new Array(n).fill(1 / 3);
  const sideways = new Array(n).fill(1 / 3);
  const highVol = new Array(n).fill(1 / 3);
  const summaries = regime_detection.summarizeRegimeSeries(bars);
  for (let i = normalizedMinBars; i < n; i += 1) {
    const prob = resolveProbabilisticRegime(summaries[i]);
    bull[i] = prob.bull_prob;
    sideways[i] = prob.sideways_prob;
    highVol[i] = prob.high_vol_prob;
  }
  const result = {
    bull_prob: bull,
    sideways_prob: sideways,
    high_vol_prob: highVol
  };
  if (cache?.set) {
    const entries = cachedByMinBars || new Map();
    entries.set(normalizedMinBars, result);
    cache.set(bars, entries);
  }
  return result;
}

function buildTechnicalSeries(bars, options = {}) {
  const params = resolveV2FeatureParameters(options);
  const closes = bars.map((b) => b.close);
  const n = closes.length;
  const ema20 = ema(closes, params.ema_fast_period);
  const ema60 = ema(closes, params.ema_slow_period);
  const { hist: macdHist } = macd(
    closes,
    params.macd_fast_period,
    params.macd_slow_period,
    params.macd_signal_period
  );
  const rsiSeries = rsi(closes, params.rsi_period);
  const atrSeries = atr(bars, params.atr_period);
  const rets = [];
  for (let i = 1; i < n; i += 1) {
    rets.push(closes[i - 1] > 0 ? (closes[i] - closes[i - 1]) / closes[i - 1] : 0);
  }
  const vol20 = rollingStddev(rets, params.volatility_period);
  const vol20Aligned = new Array(n).fill(null);
  for (let i = 1; i < n; i += 1) {
    vol20Aligned[i] = vol20[i - 1];
  }

  const emaSpread = new Array(n).fill(null);
  const priceToEma20 = new Array(n).fill(null);
  const priceToEma60 = new Array(n).fill(null);
  const ema20Slope5 = new Array(n).fill(null);
  const ema60Slope5 = new Array(n).fill(null);
  const emaTrendAge = new Array(n).fill(null);
  const emaCrossEvent = new Array(n).fill(0);
  const rsiCentered = new Array(n).fill(null);
  const rsiOverbought = new Array(n).fill(null);
  const rsiOversold = new Array(n).fill(null);
  const macdHistogramAtr = new Array(n).fill(null);
  const atrPct = new Array(n).fill(null);
  let previousTrendSign = 0;
  let trendAge = 0;
  for (let i = 0; i < n; i += 1) {
    const e20 = ema20[i];
    const e60 = ema60[i];
    const close = closes[i];
    if (Number.isFinite(e20) && Number.isFinite(e60) && Math.abs(e60) > 1e-9) {
      emaSpread[i] = (e20 - e60) / Math.abs(e60);
      if (Number.isFinite(close) && close > 0 && e20 > 0) {
        priceToEma20[i] = close / e20 - 1;
        priceToEma60[i] = close / e60 - 1;
      }

      const trendSign = e20 > e60 ? 1 : e20 < e60 ? -1 : 0;
      if (trendSign === 0) {
        trendAge = 0;
      } else if (previousTrendSign === 0 || trendSign !== previousTrendSign) {
        emaCrossEvent[i] = previousTrendSign === 0 ? 0 : trendSign;
        trendAge = 1;
      } else {
        trendAge += 1;
      }
      emaTrendAge[i] = trendSign * Math.min(trendAge, params.trend_age_cap) / params.trend_age_cap;
      previousTrendSign = trendSign;
    }

    if (i >= params.slope_lookback) {
      const prev20 = ema20[i - params.slope_lookback];
      const prev60 = ema60[i - params.slope_lookback];
      if (Number.isFinite(e20) && Number.isFinite(prev20) && e20 > 0 && prev20 > 0) {
        ema20Slope5[i] = Math.log(e20 / prev20) / params.slope_lookback;
      }
      if (Number.isFinite(e60) && Number.isFinite(prev60) && e60 > 0 && prev60 > 0) {
        ema60Slope5[i] = Math.log(e60 / prev60) / params.slope_lookback;
      }
    }

    const rsiValue = rsiSeries[i];
    if (Number.isFinite(rsiValue)) {
      rsiCentered[i] = (rsiValue - 50) / 50;
      rsiOverbought[i] = Math.max(0, (rsiValue - 70) / 30);
      rsiOversold[i] = Math.max(0, (30 - rsiValue) / 30);
    }
    if (Number.isFinite(macdHist[i]) && Number.isFinite(atrSeries[i]) && atrSeries[i] > 1e-9) {
      macdHistogramAtr[i] = macdHist[i] / atrSeries[i];
    }
    if (Number.isFinite(atrSeries[i]) && Number.isFinite(close) && close > 0) {
      atrPct[i] = atrSeries[i] / close;
    }
  }

  return {
    ema_spread: emaSpread,
    price_to_ema20: priceToEma20,
    price_to_ema60: priceToEma60,
    ema20_slope_5: ema20Slope5,
    ema60_slope_5: ema60Slope5,
    ema_trend_age: emaTrendAge,
    ema_cross_event: emaCrossEvent,
    rsi: rsiSeries,
    rsi_centered: rsiCentered,
    rsi_overbought: rsiOverbought,
    rsi_oversold: rsiOversold,
    macd_histogram: macdHist,
    macd_histogram_atr: macdHistogramAtr,
    atr_pct: atrPct,
    volatility_20: vol20Aligned,
    volume_ratio: factor_lab.volumeSurpriseFactor(bars, params.volume_lookback),
    momentum_20: factor_lab.momentumFactor(bars, params.momentum_period),
    feature_parameters: params
  };
}

function buildMultimodalSeries(bars, options = {}) {
  const tech = factor_lab.buildScannerStyleTechnicalFactorInput(bars);
  const trainingPolicy = options.training_policy || resolveMlTrainingPolicy(options);
  const skipSentiment =
    options.skip_sentiment === true || trainingPolicy.historical_training_use_sentiment !== true;
  const arCfg = config.alpha_research || {};
  const mmCfg = arCfg.multimodal_alpha && typeof arCfg.multimodal_alpha === "object" ? arCfg.multimodal_alpha : {};

  if (skipSentiment || mmCfg.enabled === false) {
    return {
      sentiment_score: new Array(bars.length).fill(null),
      multimodal_fused: tech,
      technical_only_fused: true
    };
  }

  const multimodal = {
    enabled: true,
    headlines: options.headlines || [],
    weights: mmCfg.weights,
    text_sentiment_scale: mmCfg.text_sentiment_scale,
    headline_decay_per_bar: mmCfg.headline_decay_per_bar,
    normalization: mmCfg.normalization,
    rolling_zscore_lookback: mmCfg.rolling_zscore_lookback,
    rolling_zscore_clip: mmCfg.rolling_zscore_clip
  };

  const comp = multimodal_alpha.computeMultimodalComponents(bars, multimodal, tech);
  return {
    sentiment_score: comp.text,
    multimodal_fused: comp.fused,
    technical_only_fused: false
  };
}

function futureReturnLabel(closes, i, horizon) {
  const c0 = closes[i];
  const c1 = closes[i + horizon];
  if (!Number.isFinite(c0) || !Number.isFinite(c1) || c0 <= 0) return null;
  return (c1 - c0) / c0;
}

function coreFeaturesFinite(row) {
  return CORE_FEATURE_NAMES.every((k) => Number.isFinite(row[k]));
}

function buildMlFeatureMatrix(bars, options = {}) {
  const cfg = resolveMlAlphaConfig(options);
  const trainingPolicy = resolveMlTrainingPolicy(options);
  const horizon = cfg.forward_horizon;
  const warmup = cfg.warmup_bars;
  const closes = bars.map((b) => b.close);
  const n = bars.length;
  const trainingFeatureNames = resolveTrainingFeatureNames(trainingPolicy);

  if (n < warmup + horizon + 5) {
    return {
      usable: false,
      reason: "insufficient_bars",
      n_bars: n,
      feature_names: ML_FEATURE_NAMES,
      training_feature_names: trainingFeatureNames,
      feature_schema_version: trainingPolicy.feature_schema_version,
      available_feature_schema_versions: [VALIDATED_FEATURE_SCHEMA_VERSION, FEATURE_SCHEMA_VERSION],
      legacy_technical_features: LEGACY_TECHNICAL_FEATURE_NAMES,
      rows: []
    };
  }

  const technical = buildTechnicalSeries(bars, options);
  const multimodal = buildMultimodalSeries(bars, { ...options, training_policy: trainingPolicy });
  const regime = buildRegimeProbSeries(
    bars,
    cfg.regime_min_bars,
    options.regime_feature_cache || null
  );

  const rows = [];
  for (let i = warmup; i < n - horizon; i += 1) {
    const row = {
      index: i,
      date: bars[i].date,
      ema_spread: technical.ema_spread[i],
      price_to_ema20: technical.price_to_ema20[i],
      price_to_ema60: technical.price_to_ema60[i],
      ema20_slope_5: technical.ema20_slope_5[i],
      ema60_slope_5: technical.ema60_slope_5[i],
      ema_trend_age: technical.ema_trend_age[i],
      ema_cross_event: technical.ema_cross_event[i],
      rsi: technical.rsi[i],
      rsi_centered: technical.rsi_centered[i],
      rsi_overbought: technical.rsi_overbought[i],
      rsi_oversold: technical.rsi_oversold[i],
      macd_histogram: technical.macd_histogram[i],
      macd_histogram_atr: technical.macd_histogram_atr[i],
      atr_pct: technical.atr_pct[i],
      volatility_20: technical.volatility_20[i],
      volume_ratio: technical.volume_ratio[i],
      momentum_20: technical.momentum_20[i],
      sentiment_score: multimodal.sentiment_score[i],
      multimodal_fused: multimodal.multimodal_fused[i],
      bull_prob: regime.bull_prob[i],
      sideways_prob: regime.sideways_prob[i],
      high_vol_prob: regime.high_vol_prob[i],
      pe: null,
      pb: null,
      future_return_5d: futureReturnLabel(closes, i, horizon)
    };

    // Historical fundamentals only — never backfill current snapshot into past rows.
    const histFund = options.historical_fundamentals_series;
    if (trainingPolicy.historical_training_use_fundamentals === true && histFund) {
      const snap = histFund[i] || histFund[row.date];
      if (snap) {
        row.pe = Number.isFinite(snap.pe) ? snap.pe : null;
        row.pb = Number.isFinite(snap.pb) ? snap.pb : null;
      }
    }

    if (!coreFeaturesFinite(row)) continue;
    if (!Number.isFinite(row.future_return_5d)) continue;
    rows.push(row);
  }

  const missingFeatures = [];
  const excludedFeaturesByPolicy = [];
  if (!trainingPolicy.historical_training_use_fundamentals) {
    excludedFeaturesByPolicy.push(
      "fundamentals_excluded_without_point_in_time_history",
      "pe",
      "pb"
    );
  } else if (!options.historical_fundamentals_series) {
    missingFeatures.push("historical_fundamentals_unavailable");
    missingFeatures.push("pe");
    missingFeatures.push("pb");
  }
  if (!trainingPolicy.historical_training_use_sentiment) {
    excludedFeaturesByPolicy.push(
      "sentiment_excluded_without_point_in_time_history",
      "sentiment_score"
    );
  }
  if (multimodal.technical_only_fused) {
    excludedFeaturesByPolicy.push("multimodal_fused_uses_technical_arm_only");
  }

  return {
    usable: rows.length >= 50,
    reason: rows.length >= 50 ? null : "insufficient_labeled_rows",
    n_bars: n,
    n_rows: rows.length,
    feature_names: ML_FEATURE_NAMES,
    training_feature_names: trainingFeatureNames,
    feature_schema_version: trainingPolicy.feature_schema_version,
    available_feature_schema_versions: [VALIDATED_FEATURE_SCHEMA_VERSION, FEATURE_SCHEMA_VERSION],
    legacy_technical_features: LEGACY_TECHNICAL_FEATURE_NAMES,
    training_policy: trainingPolicy,
    excluded_features_by_policy: excludedFeaturesByPolicy,
    feature_parameters: technical.feature_parameters,
    label_name: "future_return_5d",
    forward_horizon: horizon,
    warmup_bars: warmup,
    missing_features: missingFeatures,
    // Intentional causal exclusions are not degradation. Only a feature that
    // the selected training policy requires but cannot supply degrades the
    // matrix.
    degraded: missingFeatures.length > 0,
    technical_only_fused: multimodal.technical_only_fused === true,
    rows
  };
}

async function buildCurrentOverlays(symbol, bars, options = {}) {
  const overlays = {
    current_fundamentals_overlay: null,
    current_sentiment_overlay: null
  };

  try {
    const meta = options.fundamentals || fetchSymbolMeta(symbol);
    if (meta && !meta.skipped) {
      overlays.current_fundamentals_overlay = {
        pe: Number.isFinite(meta.pe) ? meta.pe : null,
        pb: Number.isFinite(meta.pb) ? meta.pb : null,
        as_of_date: bars[bars.length - 1]?.date || null,
        note: "Current snapshot only; not used in historical training rows."
      };
    }
  } catch (_) {
    overlays.current_fundamentals_overlay = { pe: null, pb: null, skipped: true };
  }

  if (options.skip_sentiment === true) {
    overlays.current_sentiment_overlay = { skipped: true };
    return overlays;
  }

  try {
    const headlines = options.headlines || [];
    if (headlines.length) {
      const tech = factor_lab.buildScannerStyleTechnicalFactorInput(bars);
      const arCfg = config.alpha_research || {};
      const mmCfg = arCfg.multimodal_alpha || {};
      const comp = multimodal_alpha.computeMultimodalComponents(
        bars,
        {
          enabled: true,
          headlines,
          weights: mmCfg.weights,
          text_sentiment_scale: mmCfg.text_sentiment_scale,
          headline_decay_per_bar: mmCfg.headline_decay_per_bar,
          normalization: mmCfg.normalization,
          rolling_zscore_lookback: mmCfg.rolling_zscore_lookback,
          rolling_zscore_clip: mmCfg.rolling_zscore_clip
        },
        tech
      );
      const last = bars.length - 1;
      overlays.current_sentiment_overlay = {
        sentiment_score: comp.text[last],
        multimodal_fused: comp.fused[last],
        headline_count: headlines.length,
        as_of_date: bars[last]?.date || null,
        note: "Current sentiment snapshot; not used in historical training when sentiment disabled."
      };
    } else {
      overlays.current_sentiment_overlay = { skipped: true, reason: "no_headlines" };
    }
  } catch (_) {
    overlays.current_sentiment_overlay = { skipped: true };
  }

  return overlays;
}

async function buildMlFeatureMatrixForSymbol(symbol, bars, options = {}) {
  return buildMlFeatureMatrix(bars, { ...options });
}

function rowToFeatureVector(row, featureNames = ML_FEATURE_NAMES) {
  return featureNames.map((k) => (Number.isFinite(row[k]) ? row[k] : null));
}

module.exports = {
  ML_FEATURE_NAMES,
  CORE_FEATURE_NAMES,
  LEGACY_V1_CORE_FEATURE_NAMES,
  LEGACY_TECHNICAL_FEATURE_NAMES,
  FEATURE_SCHEMA_VERSION,
  VALIDATED_FEATURE_SCHEMA_VERSION,
  REGIME_FEATURE_NAMES,
  FUNDAMENTAL_FEATURE_NAMES,
  SENTIMENT_FEATURE_NAMES,
  resolveMlAlphaConfig,
  resolveMlTrainingPolicy,
  resolveV2FeatureParameters,
  resolveTrainingFeatureNames,
  createRegimeFeatureCache,
  buildRegimeProbSeries,
  buildRegimeProbSeriesLegacy,
  buildMlFeatureMatrix,
  buildMlFeatureMatrixForSymbol,
  buildCurrentOverlays,
  rowToFeatureVector,
  buildTechnicalSeries,
  futureReturnLabel
};
