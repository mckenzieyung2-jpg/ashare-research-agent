/**
 * factor_lab: construct simple factors from OHLCV bars and run standard diagnostics.
 */
const { diagnoseBarsFactor } = require("../../factor_diagnostics");
const { alignFactorToForwardReturns, corr, rank, round } = require("../utils");
const { ema, rollingStddev } = require("../../indicators");
const multimodalAlpha = require("../multimodal_alpha");

/** Share volume when usable; else amount (Tencent turnover) for liquidity proxies. */
function barLiquidity(bar) {
  if (!bar) return 0;
  if (bar.volume_usable !== false && Number(bar.volume) > 0) return Number(bar.volume);
  if (Number.isFinite(bar.amount) && bar.amount > 0) return Number(bar.amount);
  return Number(bar.volume || 0);
}

function emaSeries(closes, period) {
  return ema(closes, period);
}

/** Cross-sectional-style momentum: (close - ema20) / ema20 at each bar (time-series analogue). */
function momentumFactor(bars, period = 20) {
  const closes = bars.map((b) => b.close);
  const p = Math.max(2, Number(period || 20));
  if (closes.length < p + 5) return closes.map(() => null);
  const ema20 = emaSeries(closes, p);
  return closes.map((c, i) => {
    const e = ema20[i];
    if (!Number.isFinite(c) || !Number.isFinite(e) || Math.abs(e) < 1e-9) return null;
    return (c - e) / e;
  });
}

function momentumFactor20(bars) {
  return momentumFactor(bars, 20);
}

/** Volume surprise vs 20d avg volume — O(N) sliding window. */
function volumeSurpriseFactor(bars, period = 20) {
  const p = Math.max(2, Number(period || 20));
  const vols = bars.map((b) => barLiquidity(b));
  const n = vols.length;
  const out = new Array(n).fill(null);
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    if (i < p) continue;
    if (i === p) {
      for (let j = 0; j < p; j += 1) sum += vols[j];
    } else {
      sum += vols[i - 1] - vols[i - p - 1];
    }
    const mean = sum / p;
    if (mean > 0) out[i] = vols[i] / mean;
  }
  return out;
}

function evaluateFactor(bars, factorValues, options = {}) {
  return diagnoseBarsFactor(bars, factorValues, options);
}

/** IC and RankIC at multiple forward horizons (alpha decay input). */
function icByHorizons(bars, factorValues, horizons = [1, 3, 5, 10], options = {}) {
  const alignOpts = {
    winsorize: Boolean(options.winsorize),
    winsorize_lower_pct: options.winsorize_lower_pct,
    winsorize_upper_pct: options.winsorize_upper_pct
  };
  return horizons.map((h) => {
    const { x, y } = alignFactorToForwardReturns(bars, factorValues, h, alignOpts);
    if (x.length < 15) return { horizon: h, ic: null, rank_ic: null, n: x.length };
    return {
      horizon: h,
      ic: round(corr(x, y)),
      rank_ic: round(corr(rank(x), rank(y))),
      n: x.length
    };
  });
}

/** Same causal construction as multi_timeframe_signal.js factorInput — O(N) EMA tail reads. */
function buildMtfStyleFactorInput(bars) {
  const closes = bars.map((b) => b.close);
  const n = closes.length;
  if (n <= 20) return new Array(n).fill(null);
  const ema5 = emaSeries(closes, 5);
  const ema20 = emaSeries(closes, 20);
  const out = new Array(n).fill(null);
  for (let i = 20; i < n; i += 1) {
    const e5 = ema5[i];
    const e20 = ema20[i];
    const c0 = i >= 5 ? closes[i - 5] : null;
    const mom = c0 > 0 ? (closes[i] - c0) / c0 : 0;
    out[i] =
      ((e5 - e20) / Math.max(Math.abs(e20), 1e-6)) * 5 + mom * 20;
  }
  return out;
}

/** Pure technical scanner factor — O(N) precomputed EMA / volume / 5d return. */
function buildScannerStyleTechnicalFactorInput(bars) {
  const n = bars.length;
  const closes = bars.map((b) => b.close);
  const volumes = bars.map((b) => barLiquidity(b));
  const ema20 = emaSeries(closes, 20);
  const ema60 = emaSeries(closes, 60);
  const out = new Array(n).fill(null);
  let volSum = 0;

  for (let i = 0; i < n; i += 1) {
    if (i < 20) continue;
    if (i === 20) {
      for (let j = 0; j < 20; j += 1) volSum += volumes[j];
    } else {
      volSum += volumes[i - 1] - volumes[i - 21];
    }
    const avgVol = volSum / 20;
    const volumeRatio = avgVol > 0 ? volumes[i] / avgVol : 0;
    const c0 = i >= 5 ? closes[i - 5] : null;
    const recentReturn5d = c0 > 0 ? (closes[i] - c0) / c0 : 0;
    const e20 = ema20[i];
    const e60 = ema60[i];
    out[i] =
      volumeRatio * 0.3 +
      recentReturn5d * 20 +
      ((e20 - e60) / Math.max(Math.abs(e60), 1e-6)) * 5;
  }
  return out;
}

/**
 * Same construction as market_scanner factorInput; optional multimodal fusion
 * (options.multimodal: { enabled, headlines, weights, text_sentiment_scale, headline_decay_per_bar }).
 */
function buildScannerStyleFactorInput(bars, options = {}) {
  const tech = buildScannerStyleTechnicalFactorInput(bars);
  const mm = options.multimodal;
  if (mm && mm.enabled !== false) {
    return multimodalAlpha.buildFusedScannerFactorInput(bars, mm, tech);
  }
  return tech;
}

/** Reversal: negative recent 5d return (bounded), aligned with scanner sentiment axis. */
function reversalFactor5d(bars) {
  const closes = bars.map((b) => b.close);
  return closes.map((c, i) => {
    if (i < 6) return null;
    const c0 = closes[i - 5];
    if (!Number.isFinite(c) || !Number.isFinite(c0) || c0 <= 0) return null;
    const r = (c - c0) / c0;
    return -Math.max(-0.25, Math.min(0.25, r));
  });
}

/** Short-horizon realized vol (20d std of daily returns) — O(N) rollingStddev. */
function lowVolatilityScoreFactor(bars) {
  const closes = bars.map((b) => b.close);
  const n = closes.length;
  const rets = [];
  for (let i = 1; i < n; i += 1) {
    rets.push(closes[i - 1] > 0 ? (closes[i] - closes[i - 1]) / closes[i - 1] : 0);
  }
  const volSeries = rollingStddev(rets, 20);
  const out = new Array(n).fill(null);
  for (let i = 21; i < n; i += 1) {
    const v = volSeries[i - 1];
    if (!Number.isFinite(v) || v < 1e-8) continue;
    out[i] = -v;
  }
  return out;
}

/** 5d raw return / 20d realized vol — crude risk-adjusted momentum proxy. */
function momentumOverVolFactor(bars) {
  const closes = bars.map((b) => b.close);
  const mom5 = closes.map((c, i) => {
    if (i < 5) return null;
    const c0 = closes[i - 5];
    if (!Number.isFinite(c) || !Number.isFinite(c0) || c0 <= 0) return null;
    return (c - c0) / c0;
  });
  const lv = lowVolatilityScoreFactor(bars);
  return closes.map((_, i) => {
    const a = mom5[i];
    const b = lv[i];
    if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(b) < 1e-9) return null;
    return a / Math.abs(b);
  });
}

module.exports = {
  momentumFactor,
  momentumFactor20,
  volumeSurpriseFactor,
  evaluateFactor,
  icByHorizons,
  emaSeries,
  buildMtfStyleFactorInput,
  buildScannerStyleTechnicalFactorInput,
  buildScannerStyleFactorInput,
  reversalFactor5d,
  lowVolatilityScoreFactor,
  momentumOverVolFactor
};
