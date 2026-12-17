/**
 * Regime-stratified factor validation — IC/RankIC/Sharpe/hit_ratio per composite regime bucket.
 * Uses causal prefix-only bars for each bar's regime classification.
 */
const { alignFactorToForwardReturns, corr, rank, mean, std, round } = require("./utils");
const { resolveCompositeRegime } = require("./regime_gate");
const { summarizeRegimes } = require("./regime_detection");
const { resolveAlphaResearchConfig } = require("./config_resolve");

const BUCKET_KEYS = ["bull", "sideways", "high_vol_down"];

function compositeToBucket(compositeRegime) {
  const r = typeof compositeRegime === "string" ? compositeRegime : compositeRegime?.regime;
  if (r === "trending_up") return "bull";
  if (r === "high_vol_down") return "high_vol_down";
  if (r === "sideways") return "sideways";
  return "sideways";
}

function classifyBarRegime(bars, barIndex, minBars = 30) {
  if (barIndex < minBars - 1) return null;
  const prefix = bars.slice(0, barIndex + 1);
  const summary = summarizeRegimes(prefix);
  return compositeToBucket(resolveCompositeRegime(summary).regime);
}

function bucketStats(factors, returns) {
  if (factors.length < 5) {
    return {
      n: factors.length,
      ic: null,
      rank_ic: null,
      sharpe: null,
      hit_ratio: null,
      usable: false
    };
  }
  const ic = corr(factors, returns);
  const rankIc = corr(rank(factors), rank(returns));
  const avgF = mean(factors);
  let longSum = 0;
  let longN = 0;
  let shortSum = 0;
  let shortN = 0;
  let hits = 0;
  for (let i = 0; i < factors.length; i += 1) {
    const f = factors[i];
    const r = returns[i];
    if (f >= avgF) {
      longSum += r;
      longN += 1;
    } else {
      shortSum += r;
      shortN += 1;
    }
    if ((f > avgF && r > 0) || (f < avgF && r < 0) || (f === avgF && r === 0)) hits += 1;
  }
  const longMean = longN > 0 ? longSum / longN : 0;
  const shortMean = shortN > 0 ? shortSum / shortN : 0;
  const spread = longMean - shortMean;
  const retStd = std(returns);
  const sharpe = retStd > 1e-12 ? spread / retStd : null;
  return {
    n: factors.length,
    ic: round(ic, 4),
    rank_ic: round(rankIc, 4),
    sharpe: sharpe == null ? null : round(sharpe, 4),
    hit_ratio: round(hits / factors.length, 4),
    usable: true
  };
}

function regimeStratifiedValidation(bars, factorValues, options = {}) {
  const cfg = resolveAlphaResearchConfig(options.config || {});
  const horizon = Number(options.forward_horizon || 5);
  const minPerBucket = Number(options.min_samples_per_bucket || 15);
  const alignOpts = {
    winsorize: cfg.winsorize_enabled && options.winsorize !== false,
    winsorize_lower_pct: cfg.winsorize_lower_pct,
    winsorize_upper_pct: cfg.winsorize_upper_pct
  };

  const buckets = {
    bull: { factors: [], returns: [] },
    sideways: { factors: [], returns: [] },
    high_vol_down: { factors: [], returns: [] }
  };

  const barList = bars || [];
  const factors = factorValues || [];
  for (let i = 0; i < barList.length - horizon; i += 1) {
    const fv = factors[i];
    const c0 = barList[i]?.close;
    const c1 = barList[i + horizon]?.close;
    if (!Number.isFinite(fv) || !Number.isFinite(c0) || !Number.isFinite(c1) || c0 <= 0) continue;
    const ret = (c1 - c0) / c0;
    if (!Number.isFinite(ret)) continue;
    const bucket = classifyBarRegime(barList, i);
    if (!bucket || !buckets[bucket]) continue;
    buckets[bucket].factors.push(fv);
    buckets[bucket].returns.push(ret);
  }

  const warnings = [];
  const result = {};
  for (const key of BUCKET_KEYS) {
    const stats = bucketStats(buckets[key].factors, buckets[key].returns);
    result[key] = stats;
    if (stats.n > 0 && stats.n < minPerBucket) {
      warnings.push(`insufficient_bucket_samples:${key}:${stats.n}<${minPerBucket}`);
    }
  }

  return {
    forward_horizon: horizon,
    min_samples_per_bucket: minPerBucket,
    buckets: result,
    warnings,
    usable: BUCKET_KEYS.some((k) => result[k].usable)
  };
}

module.exports = {
  compositeToBucket,
  classifyBarRegime,
  regimeStratifiedValidation
};
