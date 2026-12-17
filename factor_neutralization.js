/**
 * Cross-sectional factor neutralization (industry demean + market-cap residual).
 */
const { mean, rank } = require("./research/utils");

const EPSILON = 1e-6;

function industryDemean(values, industryKeys) {
  const out = values.map((v) => v);
  const groups = new Map();
  for (let i = 0; i < values.length; i += 1) {
    const key = String(industryKeys[i] || "").trim();
    if (!key || !Number.isFinite(values[i])) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  }
  for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    const slice = indices.map((i) => values[i]);
    const m = mean(slice);
    for (const i of indices) {
      out[i] = values[i] - m;
    }
  }
  return out;
}

function olsResidual(y, x) {
  const n = y.length;
  if (n < 3) {
    console.warn("[neutralization] olsResidual: sample size < 3; returning original y");
    return y.slice();
  }
  const mx = mean(x);
  const my = mean(y);
  let cov = 0;
  let varXSum = 0;
  for (let i = 0; i < n; i += 1) {
    cov += (x[i] - mx) * (y[i] - my);
    varXSum += (x[i] - mx) ** 2;
  }
  const varX = varXSum / n;
  if (!Number.isFinite(varX) || varX < EPSILON) {
    console.warn(
      `[neutralization] olsResidual: varX=${varX} < EPSILON (${EPSILON}); singular/collinear x — returning original y`
    );
    return y.slice();
  }
  if (varXSum <= 0) return y.slice();
  const beta = cov / varXSum;
  const alpha = my - beta * mx;
  return y.map((yi, i) => yi - (alpha + beta * x[i]));
}

function marketCapNeutralize(values, logCaps) {
  const finite = values.map((v, i) => ({ v, lc: logCaps[i], i })).filter((x) => Number.isFinite(x.v) && Number.isFinite(x.lc));
  if (finite.length < 3) {
    const n = values.length;
    const rV = rank(values.map((v) => (Number.isFinite(v) ? v : 0)));
    const rC = rank(logCaps.map((c) => (Number.isFinite(c) ? c : 0)));
    return values.map((v, i) => (Number.isFinite(v) ? (rV[i] - rC[i]) / Math.max(1, n - 1) : v));
  }
  const y = finite.map((x) => x.v);
  const x = finite.map((x) => x.lc);
  const residuals = olsResidual(y, x);
  const out = values.slice();
  finite.forEach((item, idx) => {
    out[item.i] = residuals[idx];
  });
  return out;
}

function rescaleToScore(neutralized, original, options = {}) {
  const zeroCentered = options.zero_centered === true;
  const origFinite = original.filter(Number.isFinite);
  const neuFinite = neutralized.filter(Number.isFinite);
  if (!origFinite.length || !neuFinite.length) {
    return neutralized.map((v) => (Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : v));
  }
  const origMin = Math.min(...origFinite);
  const origMax = Math.max(...origFinite);
  const origMean = mean(origFinite);
  const neuMin = Math.min(...neuFinite);
  const neuMax = Math.max(...neuFinite);
  const neuMean = mean(neuFinite);

  if (zeroCentered) {
    const neuPosSpan = Math.max(neuMax - neuMean, 0);
    const neuNegSpan = Math.max(neuMean - neuMin, 0);
    const origPosSpan = Math.max(origMax - origMean, 0);
    const origNegSpan = Math.max(origMean - origMin, 0);
    if (neuPosSpan <= EPSILON && neuNegSpan <= EPSILON) {
      return neutralized.map((v) => (Number.isFinite(v) ? Math.round(origMean) : v));
    }
    return neutralized.map((v) => {
      if (!Number.isFinite(v)) return v;
      const centered = v - neuMean;
      const scaled =
        centered >= 0
          ? origMean + (neuPosSpan > EPSILON ? (centered / neuPosSpan) * origPosSpan : 0)
          : origMean - (neuNegSpan > EPSILON ? (-centered / neuNegSpan) * origNegSpan : 0);
      return Math.max(0, Math.min(100, Math.round(scaled)));
    });
  }

  if (origMax <= origMin || neuMax <= neuMin) {
    return neutralized.map((v) => (Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : v));
  }
  return neutralized.map((v) => {
    if (!Number.isFinite(v)) return v;
    const t = (v - neuMin) / (neuMax - neuMin);
    return Math.max(0, Math.min(100, Math.round(origMin + t * (origMax - origMin))));
  });
}

function applyCrossSectionNeutralization(rows, options = {}) {
  const valid = rows.filter((r) => !r.skipped);
  if (valid.length < 3) {
    console.warn("[neutralization] skipped: fewer than 3 valid rows");
    return rows;
  }

  const fields = Array.isArray(options.fields) ? options.fields : ["final_score", "rank_score"];
  const industryEnabled = options.industry_enabled !== false;
  const capEnabled = options.market_cap_enabled !== false;
  const warnings = [];

  const industries = valid.map((r) => r.industry || r.symbol_meta?.industry || r.sector || null);
  const industryCount = new Set(industries.filter(Boolean)).size;
  if (industryEnabled && industryCount < 2) {
    warnings.push("industry_neutralization_skipped_insufficient_groups");
    console.warn("[neutralization] industry demean skipped: insufficient industry groups");
  }

  const logCaps = valid.map((r) => {
    const cap = r.float_market_cap ?? r.symbol_meta?.float_market_cap ?? r.symbol_meta?.total_market_cap;
    return Number.isFinite(cap) && cap > 0 ? Math.log(cap) : null;
  });
  const capCount = logCaps.filter(Number.isFinite).length;
  if (capEnabled && capCount < 3) {
    warnings.push("market_cap_neutralization_skipped_insufficient_data");
    console.warn("[neutralization] market-cap neutralization skipped: insufficient cap data");
  }

  for (const field of fields) {
    const original = valid.map((r) => r[field]);
    if (!original.some(Number.isFinite)) continue;

    let neutral = original.slice();
    if (industryEnabled && industryCount >= 2) {
      neutral = industryDemean(neutral, industries);
    }
    if (capEnabled && capCount >= 3) {
      neutral = marketCapNeutralize(neutral, logCaps);
    }
    const rescaled = rescaleToScore(neutral, original, {
      zero_centered: options.zero_centered_rescale === true
    });
    valid.forEach((r, i) => {
      r[`${field}_raw`] = r[field];
      r[field] = rescaled[i];
    });
  }

  valid.forEach((r) => {
    r.neutralization = {
      applied: warnings.length < 2,
      industry_field: "industry",
      cap_field: "float_market_cap",
      warnings
    };
  });

  return rows;
}

function neutralizeFactorSeries(factorValues, industryKey, logCap) {
  const v = factorValues.slice();
  if (industryKey) {
    return industryDemean(v, v.map(() => industryKey));
  }
  if (Number.isFinite(logCap)) {
    return marketCapNeutralize(v, v.map(() => logCap));
  }
  return v;
}

module.exports = {
  industryDemean,
  olsResidual,
  marketCapNeutralize,
  rescaleToScore,
  applyCrossSectionNeutralization,
  neutralizeFactorSeries
};
