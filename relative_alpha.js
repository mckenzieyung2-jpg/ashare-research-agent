/**
 * Excess return and relative strength of a stock against its index benchmark.
 *
 * Everything is aligned on the stock's own trading dates. A suspended stock has
 * gaps the index does not, so the benchmark close is taken at the latest index
 * date at or before each stock date, and the lag is reported rather than hidden.
 */

const DEFAULT_HORIZONS = [5, 20, 60];
const MAX_ALIGNMENT_LAG_DAYS = 10;

function round(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

function usableCloses(bars) {
  return (bars || [])
    .filter((bar) => bar && bar.date && Number.isFinite(Number(bar.close)) && Number(bar.close) > 0)
    .map((bar) => ({ date: String(bar.date).slice(0, 10), close: Number(bar.close) }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

function dayDiff(isoA, isoB) {
  const a = new Date(`${isoA}T12:00:00Z`);
  const b = new Date(`${isoB}T12:00:00Z`);
  return Math.round(Math.abs(b - a) / 86400000);
}

/** Latest benchmark row at or before `date`, or null when the index starts later. */
function closeOnOrBefore(series, date) {
  let lo = 0;
  let hi = series.length - 1;
  let found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].date <= date) {
      found = series[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

function pctChange(from, to) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from <= 0) return null;
  return ((to - from) / from) * 100;
}

function alignedDailyReturns(stock, benchmark, lookback) {
  const benchByDate = new Map(benchmark.map((row) => [row.date, row.close]));
  const pairs = [];
  for (let i = 1; i < stock.length; i += 1) {
    const prev = stock[i - 1];
    const cur = stock[i];
    const benchPrev = benchByDate.get(prev.date);
    const benchCur = benchByDate.get(cur.date);
    if (!Number.isFinite(benchPrev) || !Number.isFinite(benchCur)) continue;
    pairs.push({
      stock: (cur.close - prev.close) / prev.close,
      benchmark: (benchCur - benchPrev) / benchPrev
    });
  }
  return pairs.slice(-lookback);
}

function beta(pairs) {
  if (pairs.length < 20) return null;
  const n = pairs.length;
  const meanStock = pairs.reduce((sum, p) => sum + p.stock, 0) / n;
  const meanBench = pairs.reduce((sum, p) => sum + p.benchmark, 0) / n;
  let cov = 0;
  let varBench = 0;
  for (const pair of pairs) {
    cov += (pair.stock - meanStock) * (pair.benchmark - meanBench);
    varBench += (pair.benchmark - meanBench) ** 2;
  }
  if (varBench <= 1e-12) return null;
  return cov / varBench;
}

function horizonExcess(stock, benchmark, horizon) {
  if (stock.length <= horizon) {
    return { available: false, reason: "insufficient_stock_bars" };
  }
  const end = stock[stock.length - 1];
  const start = stock[stock.length - 1 - horizon];
  const benchEnd = closeOnOrBefore(benchmark, end.date);
  const benchStart = closeOnOrBefore(benchmark, start.date);
  if (!benchEnd || !benchStart) {
    return { available: false, reason: "benchmark_history_too_short" };
  }
  const lag = Math.max(dayDiff(benchEnd.date, end.date), dayDiff(benchStart.date, start.date));
  if (lag > MAX_ALIGNMENT_LAG_DAYS) {
    return { available: false, reason: "benchmark_alignment_lag_too_large", lag_days: lag };
  }
  if (benchEnd.date === benchStart.date) {
    return { available: false, reason: "benchmark_window_collapsed" };
  }
  const stockReturn = pctChange(start.close, end.close);
  const benchmarkReturn = pctChange(benchStart.close, benchEnd.close);
  if (stockReturn == null || benchmarkReturn == null) {
    return { available: false, reason: "non_positive_close" };
  }
  return {
    available: true,
    stock_return: stockReturn,
    benchmark_return: benchmarkReturn,
    excess_return: stockReturn - benchmarkReturn,
    // Ratio form compounds correctly, unlike the arithmetic difference, so it is
    // the one used for the relative-strength line.
    relative_strength: ((1 + stockReturn / 100) / (1 + benchmarkReturn / 100) - 1) * 100,
    lag_days: lag,
    window: { start_date: start.date, end_date: end.date }
  };
}

/**
 * @param {Array} stockBars      daily bars, any order, needs `date` and `close`
 * @param {Array} benchmarkBars  index daily bars, same shape
 * @param {object} options       `{ benchmark_symbol, benchmark_name, horizons }`
 */
function computeRelativeAlpha(stockBars, benchmarkBars, options = {}) {
  const horizons = Array.isArray(options.horizons) && options.horizons.length ? options.horizons : DEFAULT_HORIZONS;
  const base = {
    available: false,
    benchmark_symbol: options.benchmark_symbol || null,
    benchmark_name: options.benchmark_name || null,
    excess_return_5d: null,
    excess_return_20d: null,
    excess_return_60d: null,
    relative_strength_20d: null,
    stock_return_20d: null,
    benchmark_return_20d: null,
    beta_60d: null
  };

  const stock = usableCloses(stockBars);
  const benchmark = usableCloses(benchmarkBars);
  if (!stock.length) return { ...base, reason: "no_stock_bars" };
  if (!benchmark.length) return { ...base, reason: "no_benchmark_bars" };

  const perHorizon = {};
  for (const horizon of horizons) {
    perHorizon[horizon] = horizonExcess(stock, benchmark, horizon);
  }
  const usable = Object.values(perHorizon).filter((row) => row.available);
  if (!usable.length) {
    return { ...base, reason: perHorizon[horizons[0]]?.reason || "no_usable_horizon", horizons: perHorizon };
  }

  const h20 = perHorizon[20] || {};
  return {
    ...base,
    available: true,
    reason: null,
    as_of_date: stock[stock.length - 1].date,
    excess_return_5d: perHorizon[5]?.available ? round(perHorizon[5].excess_return) : null,
    excess_return_20d: h20.available ? round(h20.excess_return) : null,
    excess_return_60d: perHorizon[60]?.available ? round(perHorizon[60].excess_return) : null,
    relative_strength_20d: h20.available ? round(h20.relative_strength) : null,
    stock_return_20d: h20.available ? round(h20.stock_return) : null,
    benchmark_return_20d: h20.available ? round(h20.benchmark_return) : null,
    beta_60d: round(beta(alignedDailyReturns(stock, benchmark, 60)), 4),
    alignment: {
      stock_bars: stock.length,
      benchmark_bars: benchmark.length,
      max_lag_days: Math.max(...usable.map((row) => row.lag_days || 0)),
      unavailable_horizons: Object.entries(perHorizon)
        .filter(([, row]) => !row.available)
        .map(([horizon, row]) => ({ horizon: Number(horizon), reason: row.reason }))
    }
  };
}

module.exports = {
  DEFAULT_HORIZONS,
  MAX_ALIGNMENT_LAG_DAYS,
  closeOnOrBefore,
  computeRelativeAlpha
};
