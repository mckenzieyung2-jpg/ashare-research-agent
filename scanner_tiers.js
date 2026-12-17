/**
 * Four-layer scan output: strong / watch / rejected + diagnostics.
 */
const { toCompactResultRow, buildScoreBreakdown, buildWatchReasons, buildCautions, resolveWatchLevel, formatWeightedScoreExplanation } = require("./market_scanner");
const { regimeScanHints } = require("./research/regime_gate");

const HARD_SKIP_PATTERNS = [
  /^insufficient daily bars/,
  /^factor_diagnostics_disabled/,
  /^mock/,
  /^no market data/,
  /^ST /,
  /filtered$/,
  /^zombie_low_atr/,
  /^suspended/,
  /^delist/,
  /^listing/
];

const SOFT_FACTOR_REASONS = new Set([
  "factor_health_weak",
  "robustness_unstable_segment",
  "robustness_unstable_sign"
]);

function round(v, d = 4) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(d));
}

function isHardSkippedReason(reason) {
  const r = String(reason || "").toLowerCase();
  if (!r) return false;
  return HARD_SKIP_PATTERNS.some((p) => p.test(r));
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
      return parsed.filter((r) => !extractSoftRejectReasons({ factor_acceptance: { soft_reject_reasons: [], rejection_reasons: parsed } }).includes(r));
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

function hasTechnicalHighlights(row) {
  if ((row.trend_score || 0) >= 55) return true;
  if ((row.tape_heat_score || 0) >= 60) return true;
  if ((row.final_score || 0) >= 50) return true;
  if (row.candidate) return true;
  if (Array.isArray(row.primary_reasons) && row.primary_reasons.length > 1) return true;
  if ((row.liquidity_weight || 1) >= 0.85 && (row.risk_score || 0) >= 65) return true;
  return false;
}

function passesRiskGate(row, thresholds = {}) {
  const passMin = Number(thresholds.pass_score_min ?? 60);
  const hardFiltered = (row.risk_reasons || []).some((r) => String(r).includes("filtered"));
  return !hardFiltered && (row.risk_score || 0) >= passMin;
}

function classifyRowTier(row, options = {}) {
  if (row.skipped) {
    const softOnly = parseFactorRejectReason(row.reason);
    if (softOnly && softOnly.length && softOnly.every((r) => extractSoftRejectReasons({ factor_acceptance: { rejection_reasons: softOnly } }).includes(r))) {
      return "watch";
    }
    return "rejected";
  }

  const fa = row.factor_acceptance || {};
  const hardReasons = extractHardRejectReasons(row);
  const softReasons = extractSoftRejectReasons(row);

  if (hardReasons.length && !fa.soft_reject) return "rejected";
  if (fa.unvalidated === true || fa.validation_status === "deferred" || row.research_confidence?.gate === "unvalidated") {
    return hasTechnicalHighlights(row) ? "watch" : "rejected";
  }
  if (!passesRiskGate(row, options.riskThresholds)) {
    if (fa.soft_reject || softReasons.length) return "watch";
    return "rejected";
  }

  if (fa.accepted && row.candidate && passesRiskGate(row, options.riskThresholds)) {
    return "strong";
  }

  if (fa.soft_reject || softReasons.length) return "watch";

  if (hasTechnicalHighlights(row) && (row.final_score || 0) >= 45) return "watch";

  if (!fa.accepted && !fa.soft_reject) return "rejected";

  if (row.candidate) return "strong";

  return hasTechnicalHighlights(row) ? "watch" : "rejected";
}

function suggestedNextStep(row, tier) {
  if (tier === "strong") {
    return "可进入 alpha_research 全量验证与 mtf_signal 确认；通过后再考虑模拟持仓跟踪。";
  }
  const soft = extractSoftRejectReasons(row);
  if (soft.some((r) => r.includes("rank_ic_below_min"))) {
    return "运行 alpha_research summary，关注 rank_ic 与 orientation 是否改善至门槛以上。";
  }
  if (soft.some((r) => r.includes("robustness_unstable"))) {
    return "做 walk-forward / 分段稳健性复核；稳定后再提升为正式候选。";
  }
  if (soft.some((r) => r.includes("factor_health_weak"))) {
    return "拉更长样本做 factor_lab 健康度检查，并对比 decay 曲线。";
  }
  if (soft.some((r) => r.startsWith("rolling_ic_ir"))) {
    return "补充 rolling_ic 窗口与 regime 分层验证，确认 IC 稳定性。";
  }
  if (tier === "watch") {
    return "保持观察：结合 mtf_signal 与 backtest 小样本验证，勿直接下单。";
  }
  return "暂不跟踪；待数据质量、流动性或风险门槛改善后再扫描。";
}

function buildWatchCandidateRow(row, rowMapper = toCompactResultRow) {
  const compact = rowMapper(row) || {};
  const softReasons = extractSoftRejectReasons(row);
  return {
    ...compact,
    candidate_type: row.candidate_type ?? compact.candidate_type ?? null,
    watch_level: row.watch_level || resolveWatchLevel(row),
    soft_reject_reasons: softReasons,
    primary_reasons: row.primary_reasons || buildWatchReasons(row),
    primary_risks: row.primary_risks || buildCautions(row),
    score_breakdown: row.score_breakdown || buildScoreBreakdown(row),
    factor_diagnostics: row.factor_diagnostics || null,
    suggested_next_step: suggestedNextStep(row, "watch"),
    decision_tier: "watch_only"
  };
}

function buildStrongCandidateRow(row, rowMapper = toCompactResultRow) {
  const compact = rowMapper(row) || {};
  return {
    ...compact,
    candidate_type: row.candidate_type ?? compact.candidate_type ?? null,
    watch_level: row.watch_level || resolveWatchLevel(row),
    primary_reasons: row.primary_reasons || buildWatchReasons(row),
    primary_risks: row.primary_risks || buildCautions(row),
    score_breakdown: row.score_breakdown || buildScoreBreakdown(row),
    factor_diagnostics: row.factor_diagnostics || null,
    suggested_next_step: suggestedNextStep(row, "strong"),
    decision_tier: "strong_candidate"
  };
}

function buildRejectedCandidateRow(row) {
  return {
    symbol: row.symbol,
    name: row.name,
    reason: row.reason || extractHardRejectReasons(row).join("|") || "rejected",
    hard_reject_reasons: extractHardRejectReasons(row),
    source: row.source || null,
    factor_diagnostics: row.factor_diagnostics || null,
    decision_tier: "rejected"
  };
}

function countRejectReasons(rows) {
  const counts = new Map();
  for (const row of rows) {
    const reasons = row.skipped
      ? [row.reason || "skipped"]
      : extractHardRejectReasons(row).concat(extractSoftRejectReasons(row));
    for (const r of reasons) {
      const key = String(r).split(":")[0];
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([reason, count]) => ({ reason, count }));
}

function buildTierDiagnostics(results, tiers, universeMeta = {}, summary = {}) {
  const strong = tiers.strong || [];
  const watch = tiers.watch || [];
  const rejected = tiers.rejected || [];
  const valid = results.filter((r) => !r.skipped || parseFactorRejectReason(r.reason));
  const whyNoStrong = [];
  if (!strong.length) {
    whyNoStrong.push("严格因子验证下无正式候选（strong=0）");
    if (watch.length) whyNoStrong.push(`有 ${watch.length} 只观察/近失名单可继续研究验证`);
    const factorRejected = results.filter((r) => String(r.reason || "").startsWith("factor_rejected")).length;
    const faSoft = results.filter((r) => r.factor_acceptance?.soft_reject).length;
    if (factorRejected || faSoft) {
      whyNoStrong.push(`因子门槛：硬拒 ${factorRejected}，软拒 ${faSoft}`);
    }
  }
  return {
    why_no_strong_candidates: whyNoStrong,
    rejected_factor_count: summary.rejected_factor_count ?? results.filter((r) => String(r.reason || "").startsWith("factor_rejected") || r.factor_acceptance?.hard_reject).length,
    valid_count: summary.valid ?? valid.length,
    candidate_count: summary.candidates ?? strong.length,
    strong_count: strong.length,
    watch_count: watch.length,
    rejected_count: rejected.length,
    cross_section: summary.cross_section ?? null,
    market_regime: universeMeta.market_regime ?? null,
    top_reject_reasons: countRejectReasons(results),
    score_semantics: {
      tape_heat_score: "市场量价活跃度热度（非新闻情绪）",
      news_sentiment_score: "新闻/文本情绪分（仅真实来源；缺失为 null）"
    }
  };
}

function resolveActionLanguage(tier) {
  if (tier === "strong_candidate") {
    return { zh: "研究验证通过，可纳入正式候选观察", en: "Research-validated; eligible for formal watchlist" };
  }
  if (tier === "watch_only") {
    return { zh: "观察名单，待因子/多周期信号进一步验证", en: "Watchlist only; pending factor and MTF validation" };
  }
  return { zh: "暂不纳入，数据或风险门槛未通过", en: "Excluded; data quality or risk gate failed" };
}

function resolveConfidenceLevel(row, tier) {
  if (tier === "strong_candidate") {
    const fa = row.factor_acceptance || {};
    if (fa.confidence_level === "high") return "high";
    return "medium";
  }
  if (tier === "watch_only") return "low";
  return "low";
}

function buildWhyNotStronger(row, tier) {
  if (tier === "strong_candidate") return null;
  const parts = [];
  const soft = extractSoftRejectReasons(row);
  const hard = extractHardRejectReasons(row);
  if (soft.length) parts.push(`软拒因子：${soft.slice(0, 3).join("；")}`);
  if (hard.length) parts.push(`硬拒：${hard.slice(0, 2).join("；")}`);
  if (!row.candidate) parts.push("技术/量价条件未达 candidate 门槛");
  if ((row.risk_score || 0) < 60) parts.push("风险分偏低");
  if (!parts.length) parts.push("综合分或研究质量未达 strong 门槛");
  return parts.join("；");
}

function buildTieredRecommendations(strong, watch, rejected, limit = 5) {
  const eligibleStrong = (strong || []).filter(
    (row) =>
      row.candidate_stage !== "extended" &&
      row.chase_risk_level !== "high" &&
      row.chase_risk_level !== "limit_up_blocked" &&
      num(row.chase_risk_score, 0) < 55
  );
  const eligibleWatch = (watch || []).filter(
    (row) =>
      row.candidate_stage !== "extended" &&
      row.chase_risk_level !== "high" &&
      row.chase_risk_level !== "limit_up_blocked"
  );

  const out = [];
  const pickStrong = [...eligibleStrong]
    .sort((a, b) => num(b.attention_score, b.final_score || 0) - num(a.attention_score, a.final_score || 0))
    .slice(0, limit);
  const remaining = Math.max(0, limit - pickStrong.length);
  const pickWatch =
    remaining > 0
      ? [...eligibleWatch]
          .sort((a, b) => num(b.attention_score, b.final_score || 0) - num(a.attention_score, a.final_score || 0))
          .slice(0, remaining)
      : [];

  for (const row of pickStrong) {
    out.push(buildRecommendationEntry(row, "strong_candidate", out.length + 1));
  }
  for (const row of pickWatch) {
    out.push(buildRecommendationEntry(row, "watch_only", out.length + 1));
  }
  return out;
}

function num(v, fallback = 0) {
  return Number.isFinite(v) ? v : fallback;
}

function buildRecommendationEntry(row, tier, rank) {
  const action = resolveActionLanguage(tier);
  let signal = tier === "watch_only" ? "WATCH" : tier === "rejected" ? "SKIP" : row.signal || "HOLD";
  if (
    row.candidate_stage === "extended" ||
    row.chase_risk_level === "high" ||
    row.chase_risk_level === "limit_up_blocked" ||
    num(row.chase_risk_score, 0) >= 55
  ) {
    signal = "WATCH";
  } else if (row.candidate_stage === "early_watch") {
    signal = "WATCH";
  }
  return {
    rank,
    symbol: row.symbol,
    name: row.name,
    final_score: row.final_score ?? null,
    final_score_raw: row.final_score_raw ?? null,
    early_signal_score: row.early_signal_score ?? null,
    chase_risk_score: row.chase_risk_score ?? null,
    chase_risk_level: row.chase_risk_level ?? null,
    candidate_stage: row.candidate_stage ?? null,
    attention_score: row.attention_score ?? null,
    signal,
    decision_tier: tier,
    action_language: action,
    confidence_level: resolveConfidenceLevel(row, tier),
    why_not_stronger: buildWhyNotStronger(row, tier),
    watch_level: row.watch_level || resolveWatchLevel(row),
    candidate_type: row.candidate_type || null,
    tape_heat_score: row.tape_heat_score ?? null,
    news_sentiment_score: row.news_sentiment_score ?? null,
    trend_score: row.trend_score ?? null,
    risk_score: row.risk_score ?? null,
    inverted: row.inverted === true,
    research_quality_score: row.research_quality_score ?? null,
    rank_ic: row.rank_ic ?? null,
    pool_context: row.pool_context ?? null,
    close: row.close != null ? round(row.close, 2) : null,
    why: row.primary_reasons || buildWatchReasons(row),
    cautions: row.primary_risks || buildCautions(row),
    score_breakdown: row.score_breakdown || buildScoreBreakdown(row),
    weighted_score_components:
      row.weighted_score_components || row.score_breakdown?.weighted_score_components || null,
    soft_reject_reasons: tier === "watch_only" ? extractSoftRejectReasons(row) : [],
    suggested_next_step: suggestedNextStep(row, tier === "strong_candidate" ? "strong" : tier === "watch_only" ? "watch" : "rejected")
  };
}

function partitionResultsIntoTiers(results, options = {}) {
  const rowMapper = options.rowMapper || toCompactResultRow;
  const strong = [];
  const watch = [];
  const rejected = [];

  for (const row of results) {
    const tier = classifyRowTier(row, options);
    if (tier === "strong") strong.push(buildStrongCandidateRow(row, rowMapper));
    else if (tier === "watch") watch.push(buildWatchCandidateRow(row, rowMapper));
    else rejected.push(buildRejectedCandidateRow(row));
  }

  const sortFn = (a, b) => num(b.attention_score, b.final_score || 0) - num(a.attention_score, a.final_score || 0);
  strong.sort(sortFn);
  watch.sort(sortFn);

  return { strong, watch, rejected };
}

function enrichScanPayloadWithTiers(payload, results, options = {}) {
  const rowMapper = options.detailLevel === "compact" ? toCompactResultRow : (r) => {
    const { toDetailedResultRow } = require("./market_scanner");
    return toDetailedResultRow(r);
  };
  const tiers = partitionResultsIntoTiers(results, { ...options, rowMapper });
  const limit = Number(options.topN || options.limit || 8);
  const universeMeta = payload.universe_meta || {};
  const depth = universeMeta.scanner_depth || options.scanner_depth || "balanced";
  const alphaLevel = universeMeta.alpha_validation_level || options.alpha_validation_level || "balanced";

  const tieredSummary = {
    scanned: payload.summary?.scanned ?? results.length,
    valid: payload.summary?.valid ?? results.filter((r) => !r.skipped).length,
    strong_count: tiers.strong.length,
    watch_count: tiers.watch.length,
    rejected_count: tiers.rejected.length,
    candidates: tiers.strong.length,
    rejected_factor_count: payload.summary?.rejected_factor_count ?? 0,
    top_reject_reasons: countRejectReasons(results),
    current_regime: payload.summary?.current_regime ?? null,
    regime_probs: payload.summary?.regime_probs ?? null,
    regime_hints: payload.summary?.regime_hints ?? (universeMeta.market_regime ? regimeScanHints(universeMeta.market_regime.overall || universeMeta.market_regime) : [])
  };

  const diagnostics = buildTierDiagnostics(results, tiers, universeMeta, { ...payload.summary, ...tieredSummary });

  const recommendations = buildTieredRecommendations(tiers.strong, tiers.watch, tiers.rejected, limit);
  const backwardResults =
    tiers.strong.length > 0
      ? tiers.strong.slice(0, limit)
      : tiers.watch.slice(0, limit);

  const researchQueueLimit = Number(options.researchQueueLimit ?? options.research_queue_limit ?? 5);
  const { buildResearchQueue } = require("./research_queue");
  const { buildStageCandidateLists } = require("./scanner_signal_stages");
  const stageLists = buildStageCandidateLists(results, { limit });
  const mapStage = (rows) => rows.map((r) => rowMapper(r)).filter(Boolean);
  const confirmation_candidates = mapStage(stageLists.confirmation_candidates);
  const early_watch_candidates = mapStage(stageLists.early_watch_candidates);
  const extended_candidates = mapStage(stageLists.extended_candidates);
  const research_queue = buildResearchQueue(results, tiers, { limit: researchQueueLimit });
  if (!research_queue.length) {
    tieredSummary.research_queue_note = "严格过滤后暂无值得继续深研的候选。";
    diagnostics.research_queue_empty = true;
    diagnostics.research_queue_note = tieredSummary.research_queue_note;
  }

  return {
    ...payload,
    mode: options.scanTopMode ? "scan_top" : payload.mode || "scan",
    scanner_depth: depth,
    alpha_validation_level: alphaLevel,
    market_regime: universeMeta.market_regime ?? null,
    summary: { ...payload.summary, ...tieredSummary },
    strong_candidates: tiers.strong.slice(0, limit),
    watch_candidates: tiers.watch.slice(0, Math.max(limit, 8)),
    confirmation_candidates,
    early_watch_candidates,
    extended_candidates,
    rejected_candidates: tiers.rejected.slice(0, Math.max(limit, 8)),
    research_queue,
    diagnostics,
    results: backwardResults,
    candidates: tiers.strong.slice(0, limit),
    recommendations
  };
}

function formatWatchOrStrongLine(row, idx, tierLabel) {
  const soft = (row.soft_reject_reasons || []).slice(0, 2).join("；") || "—";
  const reasons = (row.primary_reasons || []).slice(0, 2).join("；") || "—";
  const risks = (row.primary_risks || []).slice(0, 2).join("；") || "—";
  const next = row.suggested_next_step || "—";
  const scoreExplain = formatWeightedScoreExplanation(row);
  const scoreLines = scoreExplain
    ? scoreExplain
        .split("\n")
        .slice(1)
        .map((l) => `   ${l}`)
        .join("\n")
    : "";
  return [
    `${idx}. [${tierLabel}] ${row.symbol} ${row.name}｜分 ${row.final_score ?? "—"}｜${row.candidate_type || "—"}`,
    scoreLines || `   基础分 ${row.base_signal_score ?? row.final_score_raw ?? "—"}｜最终 ${row.final_score ?? "—"}`,
    `   亮点：${reasons}`,
    `   软拒/风险：${soft !== "—" ? soft : risks}`,
    `   下一步：${next}`
  ].join("\n");
}

function formatStageLine(row, idx, label) {
  const why = (row.primary_reasons || []).slice(0, 2).join("；") || "—";
  const notBuy =
    row.chase_risk_level === "high" || row.chase_risk_level === "limit_up_blocked"
      ? "已异动/追高风险，等待回撤或次日确认"
      : row.candidate_stage === "early_watch"
        ? "早期异动，趋势未完全确认"
        : "scan 输出不是买入建议";
  return [
    `${idx}. [${label}] ${row.symbol} ${row.name}｜趋势确认分 ${row.final_score ?? "—"}｜早期异动分 ${row.early_signal_score ?? "—"}｜实时辅助 ${row.realtime_overlay_score ?? "—"}｜研究优先 ${row.attention_score ?? "—"}｜追高风险 ${row.chase_risk_score ?? "—"}(${row.chase_risk_level || "—"})`,
    `   亮点：${why}`,
    `   暂不买入：${notBuy}`
  ].join("\n");
}

function formatScanTopReport(payload) {
  const lines = [];
  const um = payload.universe_meta || {};
  const funnel = um.funnel || {};
  lines.push("=== A股扫描报告（研究用途，非投资建议）===");
  lines.push(
    `范围：预池 ${funnel.pre_pool_count ?? um.pre_pool_size ?? "—"} → 深扫 ${funnel.deep_scan_count ?? um.scanned_count ?? payload.summary?.scanned ?? "—"}｜深度 ${payload.scanner_depth ?? "balanced"}｜因子验证 ${payload.alpha_validation_level ?? "balanced"}`
  );
  const regime =
    payload.market_regime?.overall?.regime ||
    payload.market_regime?.regime ||
    payload.summary?.current_regime ||
    "unknown";
  lines.push(`市场体制：${regime}`);
  if (regime === "sideways" || regime === "high_vol_down") {
    lines.push("体制提示：震荡/高波动下不追高，需 alpha_research + mtf_signal 确认后再做研究结论。");
  }
  const wallMs = payload.universe_meta?.scan_performance?.wall_ms;
  if (Number.isFinite(wallMs) && wallMs > 60000) {
    lines.push(`耗时：${Math.round(wallMs / 1000)}s（扫描完成，但耗时较长，主要瓶颈是数据拉取）`);
  }
  lines.push("");

  lines.push("评分说明：final_score=历史/alpha/技术趋势确认分；early_signal_score=早期异动分；realtime_overlay_score=实时行情辅助（included_in_alpha=false）；attention_score=研究优先级（不是买入建议）；chase_risk_score=追高风险。");
  lines.push("声明：实时 quote 不参与 backtest 与 alpha IC 计算。");
  lines.push("");

  const s = payload.summary || {};
  lines.push(
    `结论：正式候选 ${s.strong_count ?? 0}｜观察 ${s.watch_count ?? 0}｜硬拒 ${s.rejected_count ?? 0}（有效行 ${s.valid ?? 0}）`
  );
  lines.push(
    `分层：趋势确认 ${(payload.confirmation_candidates || []).length}｜早期异动 ${(payload.early_watch_candidates || []).length}｜追高观察 ${(payload.extended_candidates || []).length}`
  );
  if ((s.strong_count ?? 0) === 0) {
    lines.push("说明：严格验证下没有正式候选，但 early_watch 名单可供 alpha_research / mtf_signal 跟踪。");
  }
  lines.push("");

  const confirm = (payload.confirmation_candidates || []).slice(0, 5);
  const early = (payload.early_watch_candidates || []).slice(0, 5);
  const extended = (payload.extended_candidates || []).slice(0, 5);

  if (confirm.length) {
    lines.push("【趋势确认候选】（final_score 优先，适合稳健深研；注意追高风险）");
    confirm.forEach((r, i) => lines.push(formatStageLine(r, i + 1, "确认")));
    lines.push("");
  }
  if (early.length) {
    lines.push("【早期异动候选】（early_signal_score 优先，值得观察/快速深研，不是买入）");
    early.forEach((r, i) => lines.push(formatStageLine(r, i + 1, "早期")));
    lines.push("");
  }
  if (extended.length) {
    lines.push("【追高风险候选】（已走强，仅提示等待回撤；next_tool 应为 wait_for_pullback）");
    extended.forEach((r, i) => lines.push(formatStageLine(r, i + 1, "延伸")));
    lines.push("");
  }

  const strong = (payload.strong_candidates || []).slice(0, 3);
  const watch = (payload.watch_candidates || []).slice(0, 3);
  if (strong.length && !confirm.length) {
    lines.push("【优先研究候选】");
    strong.forEach((r, i) => lines.push(formatWatchOrStrongLine(r, i + 1, "强候选")));
    lines.push("");
  }
  if (watch.length && !early.length) {
    lines.push("【观察/近失】");
    watch.forEach((r, i) => lines.push(formatWatchOrStrongLine(r, i + 1, "观察")));
    lines.push("");
  }

  const dist = s.top_reject_reasons || payload.diagnostics?.top_reject_reasons || [];
  if (dist.length) {
    lines.push("【拒因分布】");
    for (const { reason, count } of dist.slice(0, 6)) {
      lines.push(`- ${reason}: ${count}`);
    }
    lines.push("");
  }

  lines.push(require("./research_queue").formatResearchQueueSection(payload.research_queue || []));
  lines.push("");

  lines.push("【风险提示】勿将 final_score 当作买入决策分；高 chase_risk 或 limit_up_blocked 只能写「已异动，等待回撤/次日确认」。");
  lines.push("");
  lines.push("【后续动作】研究队列请走 alpha_research → mtf_signal → backtest；勿直接 BUY/SELL。");
  return lines.join("\n");
}

module.exports = {
  classifyRowTier,
  partitionResultsIntoTiers,
  enrichScanPayloadWithTiers,
  buildTieredRecommendations,
  buildTierDiagnostics,
  formatScanTopReport,
  extractSoftRejectReasons,
  extractHardRejectReasons,
  suggestedNextStep,
  isHardSkippedReason,
  hasTechnicalHighlights
};
