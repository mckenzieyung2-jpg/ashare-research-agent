/**
 * robustness: subsample / sign stability of factor–return relationship.
 */
const { alignFactorToForwardReturns, corr, rank, round } = require("../utils");
const { resolveAlphaResearchConfig } = require("../config_resolve");
const { debugAlphaResearch } = require("../debug_log");

const STABLE_VERDICTS = new Set(["ok", "stable"]);
const MIN_PER_SEGMENT = 15;
const SEGMENT_IC_GAP_THRESHOLD = 0.08;
const SIGN_CONSISTENCY_THRESHOLD = 0.67;

function icOnSlice(x, y) {
  if (x.length < MIN_PER_SEGMENT) return null;
  return round(corr(x, y), 6);
}

function rankIcOnSlice(x, y) {
  if (x.length < MIN_PER_SEGMENT) return null;
  return round(corr(rank(x), rank(y)), 6);
}

function segmentSign(ic, rankIc) {
  const v = rankIc != null && Number.isFinite(rankIc) ? rankIc : ic;
  if (v == null || !Number.isFinite(v) || Math.abs(v) < 1e-12) return 0;
  return v > 0 ? 1 : -1;
}

function chooseSegmentCount(n) {
  if (n >= MIN_PER_SEGMENT * 4) return 4;
  if (n >= MIN_PER_SEGMENT * 3) return 3;
  return null;
}

function splitSegments(x, y, segmentCount) {
  const n = x.length;
  const segLen = Math.floor(n / segmentCount);
  const segments = [];
  for (let s = 0; s < segmentCount; s += 1) {
    const start = s * segLen;
    const end = s === segmentCount - 1 ? n : (s + 1) * segLen;
    const xs = x.slice(start, end);
    const ys = y.slice(start, end);
    const ic = icOnSlice(xs, ys);
    const rankIc = rankIcOnSlice(xs, ys);
    segments.push({
      segment: s + 1,
      n: xs.length,
      ic,
      rank_ic: rankIc,
      sign: segmentSign(ic, rankIc)
    });
  }
  return segments;
}

function computeMultiSegmentStability(x, y, options = {}) {
  const segmentCount = options.segment_count || chooseSegmentCount(x.length);
  if (!segmentCount) {
    return {
      segment_count: null,
      segments: [],
      sign_consistency_ratio: null,
      max_segment_ic_gap: null,
      verdict: "insufficient_segments"
    };
  }
  const segments = splitSegments(x, y, segmentCount);
  const rankIcs = segments.map((s) => s.rank_ic).filter((v) => v != null && Number.isFinite(v));
  const pearsonIcs = segments.map((s) => s.ic).filter((v) => v != null && Number.isFinite(v));
  if (rankIcs.length < 2) {
    return {
      segment_count: segmentCount,
      segments,
      sign_consistency_ratio: null,
      max_segment_ic_gap: null,
      max_segment_rank_ic_gap: null,
      max_segment_pearson_ic_gap: null,
      verdict: "insufficient_segments"
    };
  }

  const signs = segments.map((s) => s.sign).filter((s) => s !== 0);
  let signConsistencyRatio = null;
  if (signs.length >= 2) {
    const pos = signs.filter((s) => s > 0).length;
    const neg = signs.filter((s) => s < 0).length;
    const majority = Math.max(pos, neg);
    signConsistencyRatio = round(majority / signs.length, 4);
  } else {
    signConsistencyRatio = 1;
  }

  let maxRankGap = 0;
  for (let i = 0; i < rankIcs.length; i += 1) {
    for (let j = i + 1; j < rankIcs.length; j += 1) {
      maxRankGap = Math.max(maxRankGap, Math.abs(rankIcs[i] - rankIcs[j]));
    }
  }
  const maxSegmentRankIcGap = round(maxRankGap, 6);

  let maxPearsonGap = 0;
  for (let i = 0; i < pearsonIcs.length; i += 1) {
    for (let j = i + 1; j < pearsonIcs.length; j += 1) {
      maxPearsonGap = Math.max(maxPearsonGap, Math.abs(pearsonIcs[i] - pearsonIcs[j]));
    }
  }
  const maxSegmentPearsonIcGap = round(maxPearsonGap, 6);

  let verdict = "stable";
  if (signConsistencyRatio != null && signConsistencyRatio < SIGN_CONSISTENCY_THRESHOLD) {
    verdict = "unstable_sign";
  } else if (maxSegmentRankIcGap != null && maxSegmentRankIcGap > SEGMENT_IC_GAP_THRESHOLD) {
    verdict = "unstable_segment";
  }

  debugAlphaResearch({
    hypothesisId: "H6_robustness_rank_ic",
    location: "robustness/index.js:computeMultiSegmentStability",
    message: "robustness verdict from rank_ic",
    data: {
      verdict,
      max_segment_rank_ic_gap: maxSegmentRankIcGap,
      max_segment_pearson_ic_gap: maxSegmentPearsonIcGap,
      sign_consistency_ratio: signConsistencyRatio
    }
  });

  return {
    segment_count: segmentCount,
    segments,
    sign_consistency_ratio: signConsistencyRatio,
    max_segment_ic_gap: maxSegmentRankIcGap,
    max_segment_rank_ic_gap: maxSegmentRankIcGap,
    max_segment_pearson_ic_gap: maxSegmentPearsonIcGap,
    verdict
  };
}

/**
 * Split aligned (x,y) into first/second half by time; compare IC stability.
 * Adds multi_segment_stability (3 or 4 segments) with extended verdict taxonomy.
 */
function icSubsampleStability(bars, factorValues, options = {}) {
  const cfg = resolveAlphaResearchConfig(options.config || {});
  const horizon = Number(options.forward_horizon || 5);
  const alignOpts = {
    winsorize: cfg.winsorize_enabled && options.winsorize !== false,
    winsorize_lower_pct: cfg.winsorize_lower_pct,
    winsorize_upper_pct: cfg.winsorize_upper_pct
  };
  const { x, y } = alignFactorToForwardReturns(bars, factorValues, horizon, alignOpts);
  if (x.length < 40) {
    return {
      usable: false,
      reason: "insufficient_overlapping_samples",
      n: x.length,
      verdict: "insufficient_segments"
    };
  }
  const mid = Math.floor(x.length * 0.5);
  const x1 = x.slice(0, mid);
  const y1 = y.slice(0, mid);
  const x2 = x.slice(mid);
  const y2 = y.slice(mid);
  const ic1 = icOnSlice(x1, y1);
  const ic2 = icOnSlice(x2, y2);
  const ric1 = rankIcOnSlice(x1, y1);
  const ric2 = rankIcOnSlice(x2, y2);
  const signStable =
    ric1 !== null && ric2 !== null ? Math.sign(ric1) === Math.sign(ric2) : null;
  const rank_ic_gap =
    ric1 !== null && ric2 !== null ? round(Math.abs(ric1 - ric2), 6) : null;
  const pearson_ic_gap = ic1 !== null && ic2 !== null ? round(Math.abs(ic1 - ic2), 6) : null;

  const multi = computeMultiSegmentStability(x, y, options);
  let verdict = multi.verdict;
  if (verdict === "stable" && signStable === false) verdict = "unstable_sign";
  else if (verdict === "stable" && rank_ic_gap !== null && rank_ic_gap > SEGMENT_IC_GAP_THRESHOLD) {
    verdict = "unstable_segment";
  }

  return {
    usable: true,
    n: x.length,
    forward_horizon: horizon,
    winsorized: Boolean(alignOpts.winsorize),
    first_half: { n: x1.length, ic: ic1, rank_ic: ric1 },
    second_half: { n: x2.length, ic: ic2, rank_ic: ric2 },
    sign_stable: signStable,
    ic_gap: rank_ic_gap,
    rank_ic_gap,
    pearson_ic_gap,
    multi_segment_stability: multi,
    sign_consistency_ratio: multi.sign_consistency_ratio,
    max_segment_ic_gap: multi.max_segment_ic_gap,
    max_segment_rank_ic_gap: multi.max_segment_rank_ic_gap,
    max_segment_pearson_ic_gap: multi.max_segment_pearson_ic_gap,
    segments: multi.segments,
    verdict
  };
}

function isStableVerdict(verdict) {
  return STABLE_VERDICTS.has(verdict);
}

module.exports = {
  icSubsampleStability,
  icOnSlice,
  rankIcOnSlice,
  computeMultiSegmentStability,
  isStableVerdict,
  STABLE_VERDICTS
};
