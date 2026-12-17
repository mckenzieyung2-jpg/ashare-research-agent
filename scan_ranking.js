/**
 * Separate ranking semantics: recommendation order vs research priority.
 * attention_score is research-only; recommendations must not sort by it alone.
 */
const { isRejectedStage } = require("./scanner_signal_stages");

function num(v, fallback = 0) {
  return Number.isFinite(v) ? v : fallback;
}

function round(v, d = 1) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(d));
}

function clamp(v, lo = 0, hi = 100) {
  return Math.max(lo, Math.min(hi, v));
}

function tierBonus(row) {
  if (row.decision_tier === "strong_candidate") return 12;
  if (row.decision_tier === "watch_only") return 4;
  return 0;
}

function stageBonus(stage) {
  if (stage === "confirmation") return 10;
  if (stage === "early_watch") return 4;
  if (stage === "extended") return -20;
  return 0;
}

function factorBonus(row) {
  const fa = row.factor_acceptance;
  if (fa === true || fa?.accepted === true) return 6;
  if (fa === false || fa?.hard_reject) return -20;
  if (fa?.soft_reject) return -4;
  return 0;
}

function computeRecommendationRankScore(row) {
  const finalScore = num(row.final_score, 0);
  const rq = num(row.research_quality_score, 50);
  const risk = num(row.risk_score, 50);
  const chase = num(row.chase_risk_score, 0);
  const stage = row.candidate_stage || "confirmation";

  let score =
    finalScore * 0.42 +
    rq * 0.22 +
    risk * 0.12 +
    (100 - chase) * 0.14 +
    stageBonus(stage) +
    tierBonus(row) +
    factorBonus(row);

  if (row.chase_risk_level === "high" || row.chase_risk_level === "limit_up_blocked") score -= 25;
  if (stage === "extended") score -= 15;
  if (isRejectedStage(row)) score = 0;

  return {
    recommendation_rank_score: round(clamp(score, 0, 100), 1),
    rank_basis: "recommendation"
  };
}

function compareRecommendationRank(a, b) {
  const sa = computeRecommendationRankScore(a).recommendation_rank_score;
  const sb = computeRecommendationRankScore(b).recommendation_rank_score;
  if (sb !== sa) return sb - sa;
  return num(b.final_score, 0) - num(a.final_score, 0);
}

function computeResearchPriorityScore(row, legacyCompute) {
  const chaseLevel = row.chase_risk_level;
  const chaseScore = num(row.chase_risk_score, 0);
  const stage = row.candidate_stage || "confirmation";

  let base = legacyCompute ? legacyCompute(row) : null;
  if (base == null) return null;

  const attention = num(row.attention_score, null);
  if (attention != null && stage !== "extended") {
    base = clamp(base * 0.55 + attention * 0.45, 0, 100);
  }

  if (chaseLevel === "high" || chaseLevel === "limit_up_blocked") {
    base = Math.min(base, 45);
  }
  if (stage === "extended") {
    base = Math.min(base, 50);
  }
  if (chaseScore >= 70) base -= 8;
  else if (chaseScore >= 55) base -= 4;

  return round(clamp(base, 0, 100), 1);
}

module.exports = {
  computeRecommendationRankScore,
  compareRecommendationRank,
  computeResearchPriorityScore
};
