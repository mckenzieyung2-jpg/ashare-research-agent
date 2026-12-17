/**
 * Rule-based headline sentiment when LLM is skipped — with source weights, freshness, severity.
 */
const config = require("./config.json");

const DEFAULT_SOURCE_WEIGHTS = {
  caixin: 1.15,
  eastmoney: 1.0,
  sina: 0.85,
  tushare: 0.9,
  mock: 0.5,
  unknown: 0.8
};

const NEGATIVE_PATTERNS = [
  { re: /立案|调查|警示函|监管函|处罚|违规/, score: -0.75, tag: "regulatory_risk" },
  { re: /高管.*(离任|辞职|被查)|董事长.*(离任|辞职)|总经理.*(离任|辞职)/, score: -0.65, tag: "management_exit" },
  { re: /预亏|亏损|业绩.*(下滑|暴雷|变脸)|商誉减值/, score: -0.5, tag: "earnings_stress" },
  { re: /减持|质押|爆仓|违约|债务/, score: -0.45, tag: "balance_sheet_risk" },
  { re: /停牌|退市|ST/, score: -0.55, tag: "listing_risk" }
];

const POSITIVE_PATTERNS = [
  { re: /预增|业绩.*(增长|超预期)|扭亏/, score: 0.55, tag: "earnings_positive" },
  { re: /回购|增持|分红|派息/, score: 0.4, tag: "shareholder_return" },
  { re: /中标|签约|获批|突破/, score: 0.35, tag: "business_win" }
];

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function resolveSourceWeight(source) {
  const weights = { ...DEFAULT_SOURCE_WEIGHTS, ...(config.sentiment?.source_weights || {}) };
  const key = String(source || "unknown").toLowerCase();
  return Number(weights[key] ?? weights.unknown ?? 0.8);
}

function ageDaysFromPublished(publishedAt, now = new Date()) {
  if (!publishedAt) return null;
  const d = new Date(String(publishedAt).includes("T") ? publishedAt : `${String(publishedAt).slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return Math.max(0, (now.getTime() - d.getTime()) / 86400000);
}

function freshnessWeight(ageDays, options = {}) {
  const maxAge = Number(options.max_age_days ?? config.sentiment?.max_headline_age_days ?? 3);
  const halfLife = Number(options.half_life_days ?? config.sentiment?.headline_half_life_days ?? 2);
  if (ageDays == null) return 0.35;
  if (ageDays > maxAge) return 0;
  return Math.pow(0.5, ageDays / Math.max(0.5, halfLife));
}

function keywordScore(title) {
  const t = String(title || "");
  let best = 0;
  let tag = null;
  for (const p of NEGATIVE_PATTERNS) {
    if (p.re.test(t) && Math.abs(p.score) >= Math.abs(best)) {
      best = p.score;
      tag = p.tag;
    }
  }
  if (best === 0) {
    for (const p of POSITIVE_PATTERNS) {
      if (p.re.test(t)) {
        best = p.score;
        tag = p.tag;
        break;
      }
    }
  }
  return { score: best, tag };
}

function scoreHeadlines(headlines, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const rows = [];
  let weightedSum = 0;
  let weightTotal = 0;
  const tagCounts = {};

  for (const h of headlines || []) {
    const base = Number.isFinite(Number(h.score)) && h.score !== 0 ? Number(h.score) : keywordScore(h.title).score;
    const tag = keywordScore(h.title).tag;
    const ageDays = ageDaysFromPublished(h.published_at || h.date, now);
    const freshW = freshnessWeight(ageDays, options);
    const srcW = resolveSourceWeight(h.source || options.news_source);
    const effectiveW = freshW * srcW;
    const contrib = base * effectiveW;
    if (tag) tagCounts[tag] = (tagCounts[tag] || 0) + 1;
    if (effectiveW <= 0) {
      rows.push({
        title: h.title,
        score: 0,
        base_score: base,
        effective_weight: 0,
        excluded_reason: ageDays != null && ageDays > (options.max_age_days ?? 3) ? "stale_headline" : "zero_weight"
      });
      continue;
    }
    weightedSum += contrib;
    weightTotal += effectiveW;
    rows.push({
      title: h.title,
      source: h.source,
      published_at: h.published_at,
      age_days: ageDays != null ? Number(ageDays.toFixed(2)) : null,
      base_score: Number(base.toFixed(4)),
      source_weight: srcW,
      freshness_weight: Number(freshW.toFixed(4)),
      effective_weight: Number(effectiveW.toFixed(4)),
      weighted_contribution: Number(contrib.toFixed(4)),
      tag
    });
  }

  const aggregate = weightTotal > 0 ? weightedSum / weightTotal : 0;
  return {
    headlines: rows,
    aggregate_score: Number(clamp(aggregate, -1, 1).toFixed(4)),
    score_breakdown: {
      method: "weighted_rules",
      headline_count: (headlines || []).length,
      active_headline_count: rows.filter((r) => r.effective_weight > 0).length,
      weighted_sum: Number(weightedSum.toFixed(4)),
      weight_total: Number(weightTotal.toFixed(4)),
      source_weights: { ...DEFAULT_SOURCE_WEIGHTS, ...(config.sentiment?.source_weights || {}) },
      max_headline_age_days: Number(options.max_age_days ?? config.sentiment?.max_headline_age_days ?? 3),
      half_life_days: Number(options.half_life_days ?? config.sentiment?.headline_half_life_days ?? 2),
      tag_counts: tagCounts
    }
  };
}

module.exports = {
  scoreHeadlines,
  resolveSourceWeight,
  freshnessWeight,
  keywordScore
};
