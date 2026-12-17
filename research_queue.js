/**
 * Lightweight research_queue from scan row fields only — no extra data fetches or deep tools.
 */
const {
  resolveStageNextTool,
  buildWhyNotBuyNow,
  isRejectedStage
} = require("./scanner_signal_stages");

const LAYER_FULL = "full_validation";
const LAYER_FACTOR = "factor_diagnostics";
const LAYER_LITE = "lite_screen";

const SOFT_FACTOR_REASONS = new Set([
  "factor_health_weak",
  "robustness_unstable_segment",
  "robustness_unstable_sign"
]);

const DEFAULTS = {
  research_quality_score: 50,
  risk_score: 50,
  data_quality_score: 60,
  final_score: 0
};

function round(v, d = 1) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(d));
}

function clamp(v, lo = 0, hi = 100) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(lo, Math.min(hi, v));
}

function num(v, fallback) {
  return Number.isFinite(v) ? v : fallback;
}

function parseFactorRejectReason(reason) {
  const raw = String(reason || "");
  if (!raw.startsWith("factor_rejected:")) return null;
  return raw.slice("factor_rejected:".length).split("|").filter(Boolean);
}

function extractSoftRejectReasons(row) {
  const fa = row.factor_acceptance || {};
  if (Array.isArray(fa.soft_reject_reasons) && fa.soft_reject_reasons.length) {
    return fa.soft_reject_reasons;
  }
  const all = fa.rejection_reasons || fa.hard_rejection_reasons || [];
  return all.filter((r) => {
    const base = String(r).split(":")[0];
    if (SOFT_FACTOR_REASONS.has(base)) return true;
    if (base === "rank_ic_below_min") return true;
    if (String(r).startsWith("rolling_ic_ir_below_min")) return true;
    if (String(r).startsWith("purged_cv_mean_test_ic_low")) return true;
    if (String(r).startsWith("alpha_decay_slope")) return true;
    if (String(r).startsWith("overfit_") && !String(r).includes("ic_sign_flip")) return true;
    return false;
  });
}

function extractHardRejectReasons(row) {
  if (row.skipped) {
    const parsed = parseFactorRejectReason(row.reason);
    if (parsed) {
      return parsed.filter((r) => !extractSoftRejectReasons({ factor_acceptance: { rejection_reasons: parsed } }).includes(r));
    }
    return [row.reason || "skipped"];
  }
  const fa = row.factor_acceptance || {};
  if (Array.isArray(fa.hard_rejection_reasons) && fa.hard_rejection_reasons.length) {
    return fa.hard_rejection_reasons;
  }
  if (fa.hard_reject && Array.isArray(fa.rejection_reasons)) {
    return fa.rejection_reasons.filter((r) => !extractSoftRejectReasons({ factor_acceptance: { rejection_reasons: [r] } }).includes(r));
  }
  const risks = row.risk_reasons || [];
  const hardRisk = risks.filter((r) => String(r).includes("filtered"));
  if (hardRisk.length) return hardRisk;
  if (row.risk_score === 0) return ["risk_score_zero"];
  return [];
}

function dataQualityScore(row) {
  return num(row.data_quality?.score ?? row.data_quality_score ?? row.confidence?.score, DEFAULTS.data_quality_score);
}

function isMockRow(row) {
  if (row.is_mock === true) return true;
  if (row.data_quality?.is_mock === true) return true;
  const src = String(row.source || "").toLowerCase();
  return src.includes("mock");
}

function isLiquidityUnusable(row) {
  const w = row.liquidity_weight;
  if (Number.isFinite(w) && w < 0.35) return true;
  const reasons = row.risk_reasons || [];
  return reasons.some((r) => /liquidity|amount|turnover|low_cap/i.test(String(r)));
}

function isNearMiss(row) {
  const fa = row.factor_acceptance || {};
  if (fa.soft_reject) return true;
  const soft = extractSoftRejectReasons(row);
  return soft.some((r) => r.includes("rank_ic_below_min") || r.includes("robustness") || r.includes("factor_health"));
}

function isHardExcludedFromQueue(row) {
  const fa = row.factor_acceptance || {};
  if (fa.hard_reject === true || row.factor_hard_reject === true) return true;
  const hardReasons = fa.hard_rejection_reasons || extractHardRejectReasons(row);
  if (Array.isArray(hardReasons) && hardReasons.length > 0) return true;
  if (dataQualityScore(row) < 60) return true;
  if (num(row.risk_score, DEFAULTS.risk_score) < 45) return true;
  if (isLiquidityUnusable(row)) return true;
  if (isMockRow(row)) return true;
  if (row.skipped && extractHardRejectReasons(row).length > 0 && !row.factor_acceptance?.soft_reject) return true;
  const layer = row.validation_layer;
  if (!layer && row.skipped) return true;
  if (!layer && !row.symbol) return true;
  return false;
}

function validationBonus(layer) {
  if (layer === LAYER_FULL) return 8;
  if (layer === LAYER_FACTOR) return 4;
  if (layer === LAYER_LITE) return -6;
  return 0;
}

function factorAcceptanceBonus(row) {
  const fa = row.factor_acceptance || {};
  if (fa.hard_reject || fa.accepted === false && !fa.soft_reject) return null;
  if (fa.accepted === true) return 6;
  if (fa.soft_reject || isNearMiss(row)) return -4;
  return 0;
}

function softRejectPenalty(row) {
  const soft = extractSoftRejectReasons(row);
  return soft.length * 3;
}

function instabilityPenalty(row) {
  let p = 0;
  if (row.orientation_unstable === true) p += 8;
  const ic = num(row.rank_ic ?? row.factor_diagnostics?.rank_ic, null);
  if (ic != null && ic < 0.01) p += 6;
  if (num(row.risk_score, DEFAULTS.risk_score) < 55) p += 4;
  if (dataQualityScore(row) < 65 && dataQualityScore(row) >= 60) p += 3;
  const fs = num(row.final_score, 0);
  const rq = num(row.research_quality_score, DEFAULTS.research_quality_score);
  if (fs >= 65 && rq < 45) p += 5;
  return p;
}

function tapeHeatBonus(row) {
  const heat = num(row.tape_heat_score, null);
  if (heat == null) return 0;
  if (heat >= 55 && heat <= 80) return 2;
  if (heat > 85) return -3;
  return 0;
}

function computePriorityScore(row) {
  const attention = num(row.attention_score, null);
  if (attention != null) {
    return round(clamp(attention * 0.85 + num(row.research_quality_score, DEFAULTS.research_quality_score) * 0.15, 0, 100), 1);
  }
  const finalScore = num(row.final_score, DEFAULTS.final_score);
  const earlyScore = num(row.early_signal_score, 0);
  const chaseScore = num(row.chase_risk_score, 0);
  const rq = num(row.research_quality_score, DEFAULTS.research_quality_score);
  const risk = num(row.risk_score, DEFAULTS.risk_score);
  const dq = dataQualityScore(row);
  const layer = row.validation_layer || LAYER_LITE;
  const faBonus = factorAcceptanceBonus(row);
  if (faBonus === null) return null;

  const stage = row.candidate_stage || "confirmation";
  let score;
  if (stage === "early_watch") {
    score =
      earlyScore * 0.42 +
      finalScore * 0.18 +
      rq * 0.15 +
      risk * 0.12 +
      dq * 0.13;
  } else if (stage === "extended") {
    score =
      finalScore * 0.22 +
      earlyScore * 0.18 +
      (100 - chaseScore) * 0.2 +
      rq * 0.15 +
      risk * 0.1 +
      dq * 0.15;
  } else {
    score =
      finalScore * 0.35 +
      rq * 0.25 +
      risk * 0.15 +
      dq * 0.15;
  }

  score +=
    validationBonus(layer) +
    faBonus -
    softRejectPenalty(row) -
    instabilityPenalty(row) +
    tapeHeatBonus(row);

  if (stage === "extended") score -= 8;
  if (chaseScore >= 70) score -= 12;
  else if (chaseScore >= 55) score -= 6;

  if (row.watchlist_pinned === true) score += 2;
  const ic = num(row.rank_ic ?? row.factor_diagnostics?.rank_ic, null);
  if (ic != null && ic > 0.02 && row.orientation_unstable !== true) score += 3;

  return round(Math.max(0, Math.min(100, score)), 1);
}

function resolveNextTool(row, queueTier) {
  const stage = row.candidate_stage;
  const chase = row.chase_risk_level;
  if (chase === "limit_up_blocked" || chase === "high" || stage === "extended") {
    return "wait_for_pullback";
  }
  const staged = resolveStageNextTool(row);
  if (staged === "wait_for_pullback") return staged;
  if (queueTier === "watch" && stage === "early_watch") {
    return num(row.final_score, 0) >= 58 ? "alpha_research" : "mtf_signal";
  }
  if (queueTier === "medium" && num(row.trend_score, 0) >= 65 && stage === "confirmation") {
    return "mtf_signal";
  }
  return staged || "alpha_research";
}

function resolveQueueTier(row, priorityScore) {
  if (isHardExcludedFromQueue(row)) return null;
  if (row.candidate_stage === "rejected" || isRejectedStage(row)) return null;
  const dq = dataQualityScore(row);
  const risk = num(row.risk_score, DEFAULTS.risk_score);
  const layer = row.validation_layer || LAYER_LITE;
  const soft = extractSoftRejectReasons(row);
  const fa = row.factor_acceptance || {};
  const stage = row.candidate_stage;
  const chaseLevel = row.chase_risk_level;
  const chaseScore = num(row.chase_risk_score, 0);

  if (stage === "extended") {
    if (priorityScore >= 50 && dq >= 60) return "watch";
    return null;
  }

  if (chaseLevel === "high" || chaseLevel === "limit_up_blocked") {
    return null;
  }
  if (chaseScore >= 55) {
    return priorityScore >= 55 && dq >= 60 ? "watch" : null;
  }

  if (
    stage === "confirmation" &&
    (layer === LAYER_FULL || layer === LAYER_FACTOR) &&
    dq >= 75 &&
    risk >= 60 &&
    priorityScore >= 75 &&
    !fa.hard_reject
  ) {
    return "high";
  }
  if (stage === "confirmation" && dq >= 65 && risk >= 50 && priorityScore >= 60 && !fa.hard_reject) {
    return "medium";
  }
  if (
    stage === "early_watch" &&
    num(row.early_signal_score, 0) >= 58 &&
    risk >= 48 &&
    priorityScore >= 55
  ) {
    return fa.soft_reject || soft.length ? "watch" : "medium";
  }
  if (
    fa.soft_reject ||
    soft.length > 0 ||
    isNearMiss(row) ||
    (layer === LAYER_LITE && num(row.trend_score, 0) >= 55 && risk >= 50)
  ) {
    return "watch";
  }
  if (priorityScore >= 55 && dq >= 60 && risk >= 45) return "watch";
  return null;
}

function buildWhyResearch(row, queueTier) {
  const reasons = [];
  const stage = row.candidate_stage;
  if (stage === "early_watch") reasons.push("早期异动分较高，趋势尚未完全确认");
  else if (stage === "confirmation") reasons.push("趋势确认分与研究质量达标");
  else if (stage === "extended") reasons.push("已走强但追高风险高，仅观察回撤");
  if (Array.isArray(row.primary_reasons)) reasons.push(...row.primary_reasons.slice(0, 2));
  const layer = row.validation_layer;
  if (layer === LAYER_FULL) reasons.push("已完成 full_validation 分层验证");
  else if (layer === LAYER_FACTOR) reasons.push("已通过 factor_diagnostics 层");
  else if (layer === LAYER_LITE) reasons.push("lite_screen 技术面/流动性尚可，待深研确认");
  const fa = row.factor_acceptance || {};
  if (fa.accepted) reasons.push("因子验收通过");
  else if (isNearMiss(row)) reasons.push("近失(soft_reject)，值得复核因子稳健性");
  if (num(row.early_signal_score, 0) >= 60 && stage === "early_watch") {
    reasons.push(`early_signal_score=${row.early_signal_score}`);
  }
  if (row.watchlist_pinned) reasons.push("自选股关注");
  if (queueTier === "watch") {
    reasons.push("仅观察，不是买入结论");
  }
  return [...new Set(reasons.filter(Boolean))].slice(0, 5);
}

function buildBlockingRisks(row) {
  const risks = [];
  if (Array.isArray(row.primary_risks)) risks.push(...row.primary_risks.slice(0, 2));
  const soft = extractSoftRejectReasons(row);
  for (const s of soft.slice(0, 3)) risks.push(`soft_reject: ${s}`);
  if (row.orientation_unstable) risks.push("orientation_unstable");
  if (dataQualityScore(row) < 75) risks.push(`data_quality=${dataQualityScore(row)}`);
  if (num(row.risk_score, DEFAULTS.risk_score) < 65) risks.push(`risk_score=${num(row.risk_score, DEFAULTS.risk_score)}`);
  return [...new Set(risks.filter(Boolean))].slice(0, 6);
}

function buildResearchQueueItem(row, rank, queueTier, priorityScore) {
  const nextTool = resolveNextTool(row, queueTier);
  const requiredChecks =
    nextTool === "wait_for_pullback"
      ? ["wait_for_pullback", "mtf_signal"]
      : queueTier === "watch" && nextTool === "mtf_signal"
        ? ["mtf_signal", "alpha_research"]
        : ["alpha_research", "mtf_signal"];
  return {
    rank,
    symbol: row.symbol,
    name: row.name,
    candidate_stage: row.candidate_stage ?? null,
    final_score: num(row.final_score, null),
    early_signal_score: num(row.early_signal_score, null),
    chase_risk_score: num(row.chase_risk_score, null),
    chase_risk_level: row.chase_risk_level ?? null,
    realtime_overlay_score: row.realtime_overlay_score ?? null,
    attention_score: row.attention_score ?? null,
    priority_score: priorityScore,
    queue_tier: queueTier,
    candidate_type: row.candidate_type ?? null,
    validation_layer: row.validation_layer ?? null,
    next_tool: nextTool,
    why_research: buildWhyResearch(row, queueTier),
    why_not_buy_now: buildWhyNotBuyNow(row),
    blocking_risks: buildBlockingRisks(row),
    required_checks: requiredChecks,
    pool_context: row.pool_context ?? null,
    weighted_score_components:
      row.weighted_score_components ?? row.score_breakdown?.weighted_score_components ?? null
  };
}

function collectQueueSourceRows(results, tiers) {
  const rejectedSyms = new Set((tiers.rejected || []).map((r) => r.symbol).filter(Boolean));
  const bySymbol = new Map();
  for (const row of results || []) {
    if (row?.symbol) bySymbol.set(row.symbol, row);
  }
  const ordered = [];
  const seen = new Set();
  const stageOrder = ["confirmation", "early_watch", "extended"];
  for (const stage of stageOrder) {
    for (const row of results || []) {
      if (!row?.symbol || row.skipped || seen.has(row.symbol) || rejectedSyms.has(row.symbol)) continue;
      if (row.candidate_stage !== stage) continue;
      seen.add(row.symbol);
      ordered.push(row);
    }
  }
  for (const symRow of [...(tiers.strong || []), ...(tiers.watch || [])]) {
    const raw = bySymbol.get(symRow.symbol) || symRow;
    if (!raw?.symbol || seen.has(raw.symbol) || rejectedSyms.has(raw.symbol)) continue;
    seen.add(raw.symbol);
    ordered.push(raw);
  }
  if (ordered.length) return ordered;
  for (const row of results || []) {
    if (!row?.symbol || row.skipped || rejectedSyms.has(row.symbol)) continue;
    if (isHardExcludedFromQueue(row)) continue;
    ordered.push(row);
  }
  return ordered;
}

function buildResearchQueue(results, tiers, options = {}) {
  const limit = Math.max(1, Number(options.limit ?? options.research_queue_limit ?? 5) || 5);
  const candidates = [];
  for (const row of collectQueueSourceRows(results, tiers)) {
    if (isHardExcludedFromQueue(row)) continue;
    const priorityScore = computePriorityScore(row);
    if (priorityScore == null) continue;
    const queueTier = resolveQueueTier(row, priorityScore);
    if (!queueTier) continue;
    candidates.push({ row, priorityScore, queueTier });
  }

  candidates.sort((a, b) => {
    const stageOrder = { confirmation: 0, early_watch: 1, extended: 2 };
    const sd =
      (stageOrder[a.row.candidate_stage] ?? 3) - (stageOrder[b.row.candidate_stage] ?? 3);
    if (sd !== 0) return sd;
    const tierOrder = { high: 0, medium: 1, watch: 2 };
    const td = (tierOrder[a.queueTier] ?? 9) - (tierOrder[b.queueTier] ?? 9);
    if (td !== 0) return td;
    const layerOrder = { [LAYER_FULL]: 0, [LAYER_FACTOR]: 1, [LAYER_LITE]: 2 };
    const ld =
      (layerOrder[a.row.validation_layer] ?? 3) - (layerOrder[b.row.validation_layer] ?? 3);
    if (ld !== 0) return ld;
    return b.priorityScore - a.priorityScore;
  });

  return candidates.slice(0, limit).map((c, i) =>
    buildResearchQueueItem(c.row, i + 1, c.queueTier, c.priorityScore)
  );
}

function formatResearchQueueSection(researchQueue = []) {
  const lines = [];
  lines.push("【下一步研究队列】（研究优先级，不是买入建议）");
  if (!researchQueue.length) {
    lines.push("严格过滤后暂无值得继续深研的候选。");
    return lines.join("\n");
  }
  for (const item of researchQueue.slice(0, 3)) {
    const why = (item.why_research || []).slice(0, 2).join("；") || "—";
    const notBuy = (item.why_not_buy_now || []).slice(0, 2).join("；") || "—";
    const risks = (item.blocking_risks || []).slice(0, 2).join("；") || "—";
    lines.push(
      `${item.rank}. ${item.symbol} ${item.name}｜stage=${item.candidate_stage || "—"}｜趋势确认分 ${item.final_score ?? "—"}｜早期异动分 ${item.early_signal_score ?? "—"}｜追高风险 ${item.chase_risk_score ?? "—"}(${item.chase_risk_level || "—"})`
    );
    lines.push(`   为何研究：${why}`);
    lines.push(`   为何暂不买入：${notBuy}`);
    lines.push(`   下一步：${item.next_tool}（必查：${(item.required_checks || []).join(" → ")}）`);
    lines.push(`   阻塞风险：${risks}`);
  }
  lines.push("声明：final_score=趋势确认分；early_signal_score=早期异动分；chase_risk_score=追高风险；research_queue 不是买入建议。");
  return lines.join("\n");
}

module.exports = {
  LAYER_FULL,
  LAYER_FACTOR,
  LAYER_LITE,
  DEFAULTS,
  isHardExcludedFromQueue,
  isNearMiss,
  computePriorityScore,
  resolveQueueTier,
  buildResearchQueue,
  formatResearchQueueSection
};
