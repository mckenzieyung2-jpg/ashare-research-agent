/**
 * Precompute indicator series once per bars batch; reuse in backtest/compare/strategies.
 */
const { ema, sma, rsi, atr, macd, bollingerBands, stddev } = require("./indicators");

function buildReturns(closes) {
  const n = closes.length;
  const returns = new Array(Math.max(0, n - 1));
  for (let i = 1; i < n; i += 1) {
    const prev = closes[i - 1];
    returns[i - 1] = prev > 0 ? (closes[i] - prev) / prev : 0;
  }
  return returns;
}

function buildVolumeRatioSeries(volumes, lookback = 20) {
  const n = volumes.length;
  const out = new Array(n).fill(null);
  for (let i = 0; i < n; i += 1) {
    if (i < lookback) continue;
    const slice = volumes.slice(i - lookback, i);
    const avg = slice.reduce((a, b) => a + b, 0) / Math.max(1, slice.length);
    out[i] = avg > 0 ? volumes[i] / avg : null;
  }
  return out;
}

function buildRecentReturnSeries(closes, days = 5) {
  const n = closes.length;
  const out = new Array(n).fill(null);
  for (let i = days; i < n; i += 1) {
    const prev = closes[i - days];
    out[i] = prev > 0 ? (closes[i] - prev) / prev : null;
  }
  return out;
}

function buildRollingVolatility(returns, window = 20) {
  const n = returns.length;
  const out = new Array(n + 1).fill(null);
  for (let i = window; i <= n; i += 1) {
    const slice = returns.slice(i - window, i);
    out[i] = stddev(slice);
  }
  return out;
}

/**
 * @param {Array} bars - OHLCV bars sorted by date ascending
 * @returns {object} cache with full-length series aligned to bars indices
 */
function buildIndicatorCache(bars) {
  const list = Array.isArray(bars) ? bars : [];
  const closes = list.map((b) => b.close);
  const volumes = list.map((b) => b.volume);
  const returns = buildReturns(closes);
  const ema5 = ema(closes, 5);
  const ema10 = ema(closes, 10);
  const ema20 = ema(closes, 20);
  const ema60 = ema(closes, 60);
  const ma10 = sma(closes, 10);
  const ma30 = sma(closes, 30);
  const rsiSeries = rsi(closes);
  const atrSeries = atr(list);
  const macdOut = macd(closes);
  const bb = bollingerBands(closes);
  const volumeRatio = buildVolumeRatioSeries(volumes);
  const recentReturn5d = buildRecentReturnSeries(closes, 5);
  const rollingVol = buildRollingVolatility(returns, 20);

  return {
    bars: list,
    length: list.length,
    closes,
    volumes,
    returns,
    ema5,
    ema10,
    ema20,
    ema60,
    ma10,
    ma30,
    rsi: rsiSeries,
    atr: atrSeries,
    macd: macdOut,
    macd_histogram: macdOut.hist,
    bb,
    volumeRatio,
    recentReturn5d,
    rollingVol
  };
}

function valueAt(series, idx) {
  if (!series || idx < 0 || idx >= series.length) return null;
  const v = series[idx];
  return v != null && Number.isFinite(v) ? v : null;
}

function buildDateIndex(bars) {
  const map = new Map();
  for (let i = 0; i < bars.length; i += 1) {
    map.set(bars[i].date, i);
  }
  return map;
}

module.exports = {
  buildIndicatorCache,
  buildDateIndex,
  valueAt
};
