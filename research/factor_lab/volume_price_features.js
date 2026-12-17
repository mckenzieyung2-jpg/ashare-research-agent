/**
 * Volume-price features following the definitions of qlib Alpha158
 * (microsoft/qlib, MIT, qlib/contrib/data/loader.py). Independent implementation.
 *
 * Every value at index i uses bars[0..i] only. Missing or non-positive volume
 * yields null instead of a filled number.
 */
const EPS = 1e-12;
const FAMILIES = ["CORR", "CORD", "VMA", "VSTD", "WVMA", "VSUMD"];
const DEFAULT_WINDOWS = [5, 10, 20, 60];

function shareVolume(bar) {
  const v = Number(bar?.volume);
  return bar?.volume_usable !== false && Number.isFinite(v) && v > 0 ? v : null;
}

function rollingApply(n, window, fn) {
  const out = new Array(n).fill(null);
  for (let i = window - 1; i < n; i += 1) out[i] = fn(i - window + 1, i);
  return out;
}

function windowValues(series, s, e) {
  const xs = [];
  for (let k = s; k <= e; k += 1) {
    const v = series[k];
    if (v == null || !Number.isFinite(v)) return null;
    xs.push(v);
  }
  return xs;
}

function mean(xs) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function std(xs) {
  if (xs.length < 2) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

function pearson(xs, ys) {
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let k = 0; k < xs.length; k += 1) {
    const dx = xs[k] - mx;
    const dy = ys[k] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx > EPS && syy > EPS ? sxy / Math.sqrt(sxx * syy) : null;
}

function rollingCorr(a, b, window) {
  return rollingApply(a.length, window, (s, e) => {
    const xs = windowValues(a, s, e);
    const ys = windowValues(b, s, e);
    return xs && ys ? pearson(xs, ys) : null;
  });
}

function buildVolumePriceFeatures(bars, options = {}) {
  const windows = options.windows || DEFAULT_WINDOWS;
  const families = options.families || FAMILIES;
  const n = bars.length;
  const close = bars.map((b) => (Number(b.close) > 0 ? Number(b.close) : null));
  const vol = bars.map(shareVolume);
  const logVol = vol.map((v) => (v == null ? null : Math.log(v + 1)));
  const ret = close.map((c, i) => (i > 0 && c != null && close[i - 1] != null ? c / close[i - 1] : null));
  const logVolChg = vol.map((v, i) => (i > 0 && v != null && vol[i - 1] != null ? Math.log(v / vol[i - 1] + 1) : null));
  const dVol = vol.map((v, i) => (i > 0 && v != null && vol[i - 1] != null ? v - vol[i - 1] : null));
  const absRetVol = vol.map((v, i) => (ret[i] != null && v != null ? Math.abs(ret[i] - 1) * v : null));

  const features = {};
  for (const d of windows) {
    if (families.includes("CORR")) features[`CORR${d}`] = rollingCorr(close, logVol, d);
    if (families.includes("CORD")) features[`CORD${d}`] = rollingCorr(ret, logVolChg, d);
    if (families.includes("VMA")) {
      features[`VMA${d}`] = rollingApply(n, d, (s, e) => {
        const xs = windowValues(vol, s, e);
        return xs ? mean(xs) / (vol[e] + EPS) : null;
      });
    }
    if (families.includes("VSTD")) {
      features[`VSTD${d}`] = rollingApply(n, d, (s, e) => {
        const xs = windowValues(vol, s, e);
        const sd = xs ? std(xs) : null;
        return sd == null ? null : sd / (vol[e] + EPS);
      });
    }
    if (families.includes("WVMA")) {
      features[`WVMA${d}`] = rollingApply(n, d, (s, e) => {
        const xs = windowValues(absRetVol, s, e);
        const sd = xs ? std(xs) : null;
        return sd == null ? null : sd / (mean(xs) + EPS);
      });
    }
    if (families.includes("VSUMD")) {
      features[`VSUMD${d}`] = rollingApply(n, d, (s, e) => {
        const xs = windowValues(dVol, s, e);
        if (!xs) return null;
        let up = 0;
        let down = 0;
        for (const x of xs) {
          if (x > 0) up += x;
          else down -= x;
        }
        return (up - down) / (up + down + EPS);
      });
    }
  }
  return features;
}

module.exports = {
  VOLUME_PRICE_FAMILIES: FAMILIES,
  VOLUME_PRICE_DEFAULT_WINDOWS: DEFAULT_WINDOWS,
  buildVolumePriceFeatures
};
