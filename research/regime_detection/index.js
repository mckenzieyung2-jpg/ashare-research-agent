/**
 * regime_detection: simple volatility / trend regime labels from price series.
 */
const { mean, std } = require("../utils");

function dailyReturns(closes) {
  const r = [];
  for (let i = 1; i < closes.length; i += 1) {
    if (closes[i - 1] > 0) r.push((closes[i] - closes[i - 1]) / closes[i - 1]);
  }
  return r;
}

/**
 * Compare short-window vol to long-window vol.
 * @returns { regime: 'high_vol'|'normal'|'low_vol', zscore: number, short_vol: number, long_vol: number }
 */
function detectVolatilityRegime(closes, options = {}) {
  const shortW = options.shortWindow || 10;
  const longW = options.longWindow || 60;
  const r = dailyReturns(closes);
  if (r.length < longW + 5) {
    return { regime: "unknown", reason: "insufficient_returns", zscore: null };
  }
  const shortSlice = r.slice(-shortW);
  const longSlice = r.slice(-longW);
  const shortVol = std(shortSlice);
  const longVol = std(longSlice);
  if (longVol <= 1e-12) return { regime: "unknown", reason: "zero_long_vol" };
  const ratio = shortVol / longVol;
  const longR = r.slice(-longW);
  const rollingVols = [];
  for (let i = shortW; i <= longR.length; i += 1) {
    rollingVols.push(std(longR.slice(i - shortW, i)));
  }
  const mv = mean(rollingVols);
  const svRoll = std(rollingVols);
  const z = svRoll > 1e-12 ? (shortVol - mv) / svRoll : null;
  let regime = "normal";
  if (ratio > 1.35) regime = "high_vol";
  else if (ratio < 0.75) regime = "low_vol";
  return {
    regime,
    vol_ratio: Number(ratio.toFixed(4)),
    short_vol: Number(shortVol.toFixed(6)),
    long_vol: Number(longVol.toFixed(6)),
    zscore: Number.isFinite(z) ? Number(z.toFixed(4)) : null
  };
}

/** EMA5 vs EMA20 trend regime (last bar). */
function detectTrendRegime(closes) {
  if (closes.length < 25) return { regime: "unknown", reason: "insufficient_closes" };
  const k = (p) => 2 / (p + 1);
  const ema = (period) => {
    const kk = k(period);
    let prev = closes[0];
    const s = [];
    for (let i = 0; i < closes.length; i += 1) {
      prev = i === 0 ? closes[i] : closes[i] * kk + prev * (1 - kk);
      s.push(prev);
    }
    return s;
  };
  const e5 = ema(5);
  const e20 = ema(20);
  const i = closes.length - 1;
  const spread = (e5[i] - e20[i]) / (Math.abs(e20[i]) || 1e-9);
  let regime = "neutral";
  if (spread > 0.02) regime = "bull";
  else if (spread < -0.02) regime = "bear";
  return {
    regime,
    ema5: Number(e5[i].toFixed(4)),
    ema20: Number(e20[i].toFixed(4)),
    spread_pct: Number((spread * 100).toFixed(4))
  };
}

function summarizeRegimes(bars) {
  const closes = bars.map((b) => b.close);
  return {
    volatility: detectVolatilityRegime(closes),
    trend: detectTrendRegime(closes),
    as_of_date: bars.length ? bars[bars.length - 1].date : null
  };
}

/**
 * Build the same causal summary as summarizeRegimes(bars.slice(0, i + 1))
 * for every bar without rescanning the complete prefix.
 */
function summarizeRegimeSeries(bars, options = {}) {
  const rows = bars || [];
  const closes = rows.map((bar) => bar.close);
  const shortW = options.shortWindow || 10;
  const longW = options.longWindow || 60;
  const returns = [];
  const ema5 = new Array(closes.length);
  const ema20 = new Array(closes.length);
  const k5 = 2 / 6;
  const k20 = 2 / 21;
  let previousEma5;
  let previousEma20;
  const summaries = new Array(rows.length);

  for (let i = 0; i < closes.length; i += 1) {
    const close = closes[i];
    previousEma5 = i === 0 ? close : close * k5 + previousEma5 * (1 - k5);
    previousEma20 = i === 0 ? close : close * k20 + previousEma20 * (1 - k20);
    ema5[i] = previousEma5;
    ema20[i] = previousEma20;
    if (i >= 1 && closes[i - 1] > 0) {
      returns.push((close - closes[i - 1]) / closes[i - 1]);
    }

    let volatility;
    if (returns.length < longW + 5) {
      volatility = { regime: "unknown", reason: "insufficient_returns", zscore: null };
    } else {
      const shortSlice = returns.slice(-shortW);
      const longSlice = returns.slice(-longW);
      const shortVol = std(shortSlice);
      const longVol = std(longSlice);
      if (longVol <= 1e-12) {
        volatility = { regime: "unknown", reason: "zero_long_vol" };
      } else {
        const ratio = shortVol / longVol;
        const rollingVols = [];
        for (let cursor = shortW; cursor <= longSlice.length; cursor += 1) {
          rollingVols.push(std(longSlice.slice(cursor - shortW, cursor)));
        }
        const rollingMean = mean(rollingVols);
        const rollingStd = std(rollingVols);
        const zscore =
          rollingStd > 1e-12 ? (shortVol - rollingMean) / rollingStd : null;
        let regime = "normal";
        if (ratio > 1.35) regime = "high_vol";
        else if (ratio < 0.75) regime = "low_vol";
        volatility = {
          regime,
          vol_ratio: Number(ratio.toFixed(4)),
          short_vol: Number(shortVol.toFixed(6)),
          long_vol: Number(longVol.toFixed(6)),
          zscore: Number.isFinite(zscore) ? Number(zscore.toFixed(4)) : null
        };
      }
    }

    let trend;
    if (i + 1 < 25) {
      trend = { regime: "unknown", reason: "insufficient_closes" };
    } else {
      const spread = (ema5[i] - ema20[i]) / (Math.abs(ema20[i]) || 1e-9);
      let regime = "neutral";
      if (spread > 0.02) regime = "bull";
      else if (spread < -0.02) regime = "bear";
      trend = {
        regime,
        ema5: Number(ema5[i].toFixed(4)),
        ema20: Number(ema20[i].toFixed(4)),
        spread_pct: Number((spread * 100).toFixed(4))
      };
    }

    summaries[i] = {
      volatility,
      trend,
      as_of_date: rows[i]?.date || null
    };
  }
  return summaries;
}

module.exports = {
  detectVolatilityRegime,
  detectTrendRegime,
  summarizeRegimes,
  summarizeRegimeSeries,
  dailyReturns
};
