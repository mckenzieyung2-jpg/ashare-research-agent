/**
 * Shared technical indicators (pure functions, no IO).
 */
const config = require("./config.json");

function indicatorCfg() {
  return config.indicators || {};
}

function ema(values, period) {
  const k = 2 / (period + 1);
  const result = [];
  let prev = values[0];
  for (let i = 0; i < values.length; i += 1) {
    const val = values[i];
    prev = i === 0 ? val : val * k + prev * (1 - k);
    result.push(prev);
  }
  return result;
}

function sma(values, period) {
  const n = values.length;
  const out = new Array(n);
  if (!n || period <= 0) {
    for (let i = 0; i < n; i += 1) out[i] = null;
    return out;
  }
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    out[i] = i < period - 1 ? null : sum / period;
  }
  return out;
}

function stddev(values) {
  if (!values.length) return 0;
  const m = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((acc, v) => acc + (v - m) ** 2, 0) / values.length);
}

/** O(N) rolling population stddev; out[i] null until window full. */
function rollingStddev(values, period) {
  const n = values.length;
  const out = new Array(n);
  if (!n || period <= 0) {
    for (let i = 0; i < n; i += 1) out[i] = null;
    return out;
  }
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    sum += v;
    sumSq += v * v;
    if (i >= period) {
      const old = values[i - period];
      sum -= old;
      sumSq -= old * old;
    }
    if (i < period - 1) {
      out[i] = null;
    } else {
      const m = sum / period;
      const variance = sumSq / period - m * m;
      out[i] = Math.sqrt(Math.max(0, variance));
    }
  }
  return out;
}

function lastValid(series) {
  for (let i = series.length - 1; i >= 0; i -= 1) {
    if (series[i] != null && Number.isFinite(series[i])) return series[i];
  }
  return null;
}

function rsi(closes, period = 14) {
  const p = period || indicatorCfg().rsi_period || 14;
  const out = closes.map(() => null);
  if (closes.length < p + 1) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= p; i += 1) {
    const ch = closes[i] - closes[i - 1];
    if (ch >= 0) avgGain += ch;
    else avgLoss -= ch;
  }
  avgGain /= p;
  avgLoss /= p;
  const rs0 = avgLoss === 0 ? 100 : avgGain / avgLoss;
  out[p] = 100 - 100 / (1 + rs0);
  for (let i = p + 1; i < closes.length; i += 1) {
    const ch = closes[i] - closes[i - 1];
    const gain = ch > 0 ? ch : 0;
    const loss = ch < 0 ? -ch : 0;
    avgGain = (avgGain * (p - 1) + gain) / p;
    avgLoss = (avgLoss * (p - 1) + loss) / p;
    const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
    out[i] = 100 - 100 / (1 + rs);
  }
  return out;
}

function bollingerBands(closes, period = 20, stdDev = 2) {
  const p = period || indicatorCfg().bb_period || 20;
  const mult = stdDev || indicatorCfg().bb_std || 2;
  const mid = sma(closes, p);
  const stdSeries = rollingStddev(closes, p);
  return closes.map((_, i) => {
    if (i < p - 1) return { upper: null, middle: null, lower: null };
    const m = mid[i];
    const s = stdSeries[i];
    return { upper: m + mult * s, middle: m, lower: m - mult * s };
  });
}

function trueRange(bars) {
  return bars.map((b, i) => {
    if (i === 0) return b.high - b.low;
    const prevClose = bars[i - 1].close;
    return Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
  });
}

function atr(bars, period = 14) {
  const p = period || indicatorCfg().atr_period || 14;
  const tr = trueRange(bars);
  const out = tr.map(() => null);
  if (tr.length < p) return out;
  let sum = tr.slice(0, p).reduce((a, b) => a + b, 0);
  out[p - 1] = sum / p;
  for (let i = p; i < tr.length; i += 1) {
    out[i] = (out[i - 1] * (p - 1) + tr[i]) / p;
  }
  return out;
}

function adx(bars, period = 14) {
  const p = period || indicatorCfg().adx_period || 14;
  const len = bars.length;
  const plusDM = bars.map(() => 0);
  const minusDM = bars.map(() => 0);
  for (let i = 1; i < len; i += 1) {
    const up = bars[i].high - bars[i - 1].high;
    const down = bars[i - 1].low - bars[i].low;
    plusDM[i] = up > down && up > 0 ? up : 0;
    minusDM[i] = down > up && down > 0 ? down : 0;
  }
  const tr = trueRange(bars);
  const atrSeries = atr(bars, p);
  const plusDI = bars.map((_, i) => (atrSeries[i] > 0 ? (100 * plusDM[i]) / atrSeries[i] : null));
  const minusDI = bars.map((_, i) => (atrSeries[i] > 0 ? (100 * minusDM[i]) / atrSeries[i] : null));
  const dx = bars.map((_, i) => {
    if (plusDI[i] == null || minusDI[i] == null) return null;
    const s = plusDI[i] + minusDI[i];
    if (s <= 0) return null;
    return (100 * Math.abs(plusDI[i] - minusDI[i])) / s;
  });
  const out = dx.map(() => null);
  let start = p * 2 - 1;
  if (start >= len) return out;
  let validDx = dx.slice(p, start + 1).filter((x) => x != null);
  if (!validDx.length) return out;
  let adxVal = validDx.reduce((a, b) => a + b, 0) / validDx.length;
  out[start] = adxVal;
  for (let i = start + 1; i < len; i += 1) {
    if (dx[i] == null) continue;
    adxVal = (adxVal * (p - 1) + dx[i]) / p;
    out[i] = adxVal;
  }
  return out;
}

function obv(bars) {
  const out = [];
  let acc = 0;
  for (let i = 0; i < bars.length; i += 1) {
    if (i === 0) {
      acc = bars[i].volume || 0;
    } else if (bars[i].close > bars[i - 1].close) {
      acc += bars[i].volume || 0;
    } else if (bars[i].close < bars[i - 1].close) {
      acc -= bars[i].volume || 0;
    }
    out.push(acc);
  }
  return out;
}

function macd(closes, fast = 12, slow = 26, signal = 9) {
  const f = fast || indicatorCfg().macd_fast || 12;
  const s = slow || indicatorCfg().macd_slow || 26;
  const sig = signal || indicatorCfg().macd_signal || 9;
  const emaFast = ema(closes, f);
  const emaSlow = ema(closes, s);
  const diff = emaFast.map((v, i) => v - emaSlow[i]);
  const dea = ema(diff, sig);
  const hist = diff.map((v, i) => v - dea[i]);
  return { diff, dea, hist };
}

function stochastic(bars, period = 14, smoothK = 3) {
  const p = period || indicatorCfg().stoch_period || 14;
  const sk = smoothK || indicatorCfg().stoch_smooth || 3;
  const rawK = bars.map((_, i) => {
    if (i < p - 1) return null;
    const slice = bars.slice(i - p + 1, i + 1);
    const hi = Math.max(...slice.map((b) => b.high));
    const lo = Math.min(...slice.map((b) => b.low));
    if (hi <= lo) return 50;
    return (100 * (bars[i].close - lo)) / (hi - lo);
  });
  const k = sma(rawK.map((v) => (v == null ? 0 : v)), sk).map((v, i) => (rawK[i] == null ? null : v));
  const d = sma(k.map((v) => (v == null ? 0 : v)), sk).map((v, i) => (k[i] == null ? null : v));
  return { k, d };
}

function williamsR(bars, period = 14) {
  const p = period || indicatorCfg().williams_period || 14;
  return bars.map((b, i) => {
    if (i < p - 1) return null;
    const slice = bars.slice(i - p + 1, i + 1);
    const hi = Math.max(...slice.map((x) => x.high));
    const lo = Math.min(...slice.map((x) => x.low));
    if (hi <= lo) return -50;
    return (-100 * (hi - b.close)) / (hi - lo);
  });
}

function cci(bars, period = 20) {
  const p = period || indicatorCfg().cci_period || 20;
  return bars.map((b, i) => {
    if (i < p - 1) return null;
    const slice = bars.slice(i - p + 1, i + 1);
    const tp = slice.map((x) => (x.high + x.low + x.close) / 3);
    const m = tp.reduce((a, x) => a + x, 0) / p;
    const md = tp.reduce((a, x) => a + Math.abs(x - m), 0) / p;
    if (md <= 0) return 0;
    const cur = (b.high + b.low + b.close) / 3;
    return (cur - m) / (0.015 * md);
  });
}

function computeScannerIndicators(bars) {
  const closes = bars.map((b) => b.close);
  const volumes = bars.map((b) => b.volume);
  const { hist: macdHistSeries } = macd(closes);
  const ema20Series = ema(closes, 20);
  const ema60Series = ema(closes, 60);
  const returns = [];
  for (let i = 1; i < closes.length; i += 1) {
    returns.push((closes[i] - closes[i - 1]) / closes[i - 1]);
  }
  const latest = bars[bars.length - 1];
  const prev5 = bars[bars.length - 6];
  const last20Volumes = volumes.slice(-21, -1);
  const avg20Volume = last20Volumes.length
    ? last20Volumes.reduce((acc, v) => acc + v, 0) / last20Volumes.length
    : 0;
  const volumeRatio = avg20Volume > 0 ? latest.volume / avg20Volume : 0;
  const recentReturn5d = prev5 ? (latest.close - prev5.close) / prev5.close : 0;
  const volatility = stddev(returns.slice(-20));
  const rsiSeries = rsi(closes);
  const bb = bollingerBands(closes);
  const hi20 = Math.max(...closes.slice(-20));
  const ema5Series = ema(closes, 5);
  return {
    close: latest.close,
    volume: latest.volume,
    turnover: latest.close * latest.volume,
    ema5: ema5Series[ema5Series.length - 1],
    ema10: lastValid(ema(closes, 10)),
    ema20: ema20Series[ema20Series.length - 1],
    ema60: ema60Series[ema60Series.length - 1],
    macd_histogram: macdHistSeries[macdHistSeries.length - 1],
    volume_ratio: volumeRatio,
    recent_return_5d: recentReturn5d,
    volatility,
    rsi: rsiSeries[rsiSeries.length - 1],
    bb_upper: bb[bb.length - 1]?.upper,
    bb_lower: bb[bb.length - 1]?.lower,
    bb_middle: bb[bb.length - 1]?.middle,
    high_20d: hi20,
    atr: lastValid(atr(bars)),
    adx: lastValid(adx(bars))
  };
}

module.exports = {
  indicatorCfg,
  ema,
  sma,
  stddev,
  rollingStddev,
  rsi,
  bollingerBands,
  atr,
  adx,
  obv,
  macd,
  stochastic,
  williamsR,
  cci,
  computeScannerIndicators,
  lastValid
};
