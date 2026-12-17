/** Shared stats for Alpha Research Layer (no external deps). */

function mean(values) {
  if (!values.length) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function std(values) {
  if (!values.length) return 0;
  const m = mean(values);
  const v = values.reduce((acc, x) => acc + (x - m) ** 2, 0) / values.length;
  return Math.sqrt(v);
}

function corr(a, b) {
  if (!a.length || a.length !== b.length) return 0;
  const ma = mean(a);
  const mb = mean(b);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i += 1) {
    const xa = a[i] - ma;
    const xb = b[i] - mb;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  if (da <= 0 || db <= 0) return 0;
  return num / Math.sqrt(da * db);
}

/** Average rank for ties; deterministic via (value, original_index) sort. */
function rank(values) {
  const n = values.length;
  if (!n) return [];
  const sorted = values
    .map((v, i) => ({ v, i }))
    .sort((a, b) => (a.v === b.v ? a.i - b.i : a.v - b.v));
  const out = new Array(n).fill(0);
  let idx = 0;
  while (idx < n) {
    let j = idx + 1;
    while (j < n && sorted[j].v === sorted[idx].v) j += 1;
    const avgRank = (idx + 1 + j) / 2;
    for (let k = idx; k < j; k += 1) {
      out[sorted[k].i] = avgRank;
    }
    idx = j;
  }
  return out;
}

function round(v, d = 6) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(d));
}

/**
 * Lower/upper quantile clip on a series aligned 1:1 with input indices.
 * Non-finite entries pass through unchanged at the same index (causal alignment preserved).
 */
function winsorizeValues(values, lowerPct = 0.01, upperPct = 0.99) {
  const n = values.length;
  if (!n) return [];
  const finite = [];
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (Number.isFinite(v)) finite.push(v);
  }
  if (!finite.length) {
    const out = new Array(n);
    for (let i = 0; i < n; i += 1) out[i] = values[i];
    return out;
  }
  finite.sort((a, b) => a - b);
  const fn = finite.length;
  const loIdx = Math.max(0, Math.min(fn - 1, Math.floor(lowerPct * (fn - 1))));
  const hiIdx = Math.max(0, Math.min(fn - 1, Math.ceil(upperPct * (fn - 1))));
  const lo = finite[loIdx];
  const hi = finite[hiIdx];
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      out[i] = v;
    } else if (v < lo) {
      out[i] = lo;
    } else if (v > hi) {
      out[i] = hi;
    } else {
      out[i] = v;
    }
  }
  return out;
}

function spearmanCorr(a, b) {
  if (!a.length || a.length !== b.length) return 0;
  return corr(rank(a), rank(b));
}

function forwardReturnsFromBars(bars, horizon) {
  const out = { x: [], y: [], dates: [] };
  for (let i = 0; i < bars.length - horizon; i += 1) {
    const c0 = bars[i].close;
    const c1 = bars[i + horizon].close;
    if (!Number.isFinite(c0) || !Number.isFinite(c1) || c0 <= 0) continue;
    out.y.push((c1 - c0) / c0);
    out.dates.push(bars[i].date);
  }
  return out;
}

/**
 * Pairwise-aligned factor / forward-return series (canonical causal alignment).
 * Valid (factor, return) pairs are pushed together; optional winsorize clips
 * x and y in parallel without changing length or index correspondence.
 */
function buildSeriesFromBars(bars, factorValues, horizon, seriesOptions = {}) {
  const x = [];
  const y = [];
  const dates = [];
  const barList = bars || [];
  const factors = factorValues || [];

  for (let i = 0; i < barList.length - horizon; i += 1) {
    const fv = factors[i];
    const c0 = barList[i]?.close;
    const c1 = barList[i + horizon]?.close;
    if (!Number.isFinite(fv) || !Number.isFinite(c0) || !Number.isFinite(c1) || c0 <= 0) continue;
    const ret = (c1 - c0) / c0;
    if (!Number.isFinite(ret)) continue;
    x.push(fv);
    y.push(ret);
    if (barList[i]?.date != null) dates.push(barList[i].date);
  }

  if (seriesOptions.winsorize && x.length >= 10) {
    const lower = seriesOptions.winsorize_lower_pct ?? 0.01;
    const upper = seriesOptions.winsorize_upper_pct ?? 0.99;
    return {
      x: winsorizeValues(x, lower, upper),
      y: winsorizeValues(y, lower, upper),
      dates,
      winsorized: true
    };
  }

  return { x, y, dates, winsorized: false };
}

function alignFactorToForwardReturns(bars, factorValues, horizon, options = {}) {
  return buildSeriesFromBars(bars, factorValues, horizon, {
    winsorize: Boolean(options.winsorize),
    winsorize_lower_pct: options.winsorize_lower_pct ?? 0.01,
    winsorize_upper_pct: options.winsorize_upper_pct ?? 0.99
  });
}

module.exports = {
  mean,
  std,
  corr,
  rank,
  round,
  winsorizeValues,
  spearmanCorr,
  forwardReturnsFromBars,
  buildSeriesFromBars,
  alignFactorToForwardReturns
};
