/**
 * Early-signal / chase-risk / candidate-stage scoring for scan_top.
 * final_score = trend confirmation; early_signal_score = early anomaly radar.
 */
const {
  calcLimitPrices,
  getLimitPct,
  isLimitUpLocked,
  nearLimit
} = require("./a_share_limits");

function clamp(v, lo = 0, hi = 100) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(lo, Math.min(hi, v));
}

function round(v, d = 1) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(d));
}

function num(v, fallback = null) {
  return Number.isFinite(v) ? v : fallback;
}

function normalizePctChg(v) {
  if (!Number.isFinite(v)) return null;
  return Math.abs(v) > 1 ? v / 100 : v;
}

function resolvePctChg(row, item, bars) {
  const fromRow = normalizePctChg(row?.pct_chg);
  if (fromRow != null) return fromRow;
  const snap = normalizePctChg(item?._snapshot?.pct_chg ?? item?.pct_chg);
  if (snap != null) return snap;
  if (bars && bars.length >= 2) {
    const last = bars[bars.length - 1];
    const prev = bars[bars.length - 2];
    if (prev.close > 0) return (last.close - prev.close) / prev.close;
  }
  return null;
}

function recentReturn1d(bars) {
  if (!bars || bars.length < 2) return null;
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  if (!prev?.close) return null;
  return (last.close - prev.close) / prev.close;
}

function priceDistanceFromEma20(indicators) {
  const close = indicators?.close;
  const ema20 = indicators?.ema20;
  if (!Number.isFinite(close) || !Number.isFinite(ema20) || ema20 <= 0) return null;
  return (close - ema20) / ema20;
}

function upperShadowRatio(bar) {
  if (!bar || !Number.isFinite(bar.close) || bar.close <= 0) return null;
  const bodyTop = Math.max(num(bar.open, bar.close), bar.close);
  return Math.max(0, (bar.high - bodyTop) / bar.close);
}

function limitContext(bars, item) {
  if (!bars?.length) {
    return { limitUp: null, nearLimitUp: false, limitUpLocked: false, limitPct: getLimitPct(item?.symbol, item?.name) };
  }
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const prevClose = prev?.close ?? last.open ?? last.close;
  const limitPct = getLimitPct(item?.symbol, item?.name);
  const { limitUp } = calcLimitPrices(prevClose, limitPct);
  return {
    limitUp,
    limitPct,
    prevClose,
    nearLimitUp: limitUp != null && nearLimit(last.close, limitUp, 0.004),
    limitUpLocked: isLimitUpLocked(last, prevClose, item?.symbol, item?.name)
  };
}

function scoreVolumeRatioEarly(vr) {
  if (!Number.isFinite(vr) || vr <= 0) return 15;
  if (vr >= 1.3 && vr <= 2.8) return clamp(40 + (vr - 1.3) * 35);
  if (vr > 2.8 && vr <= 3.5) return clamp(95 - (vr - 2.8) * 25);
  if (vr > 3.5) return clamp(55 - (vr - 3.5) * 12, 10, 70);
  if (vr >= 1.1) return clamp(25 + (vr - 1.1) * 30);
  return clamp(vr * 20);
}

function scoreTurnoverAmplification(row, indicators) {
  const vr = num(row?.volume_ratio, num(indicators?.volume_ratio, 0));
  const tape = num(row?.tape_heat_score, 50);
  const liq = num(row?.liquidity_weight, 1);
  const vrPart = scoreVolumeRatioEarly(vr) * 0.55;
  const tapePart = clamp(tape * 0.45, 0, 45);
  return clamp(vrPart + tapePart * liq, 0, 100);
}

function scoreModerateDailyMove(pct) {
  if (pct == null) return 45;
  const p = pct * 100;
  if (p >= 1 && p <= 4.5) return clamp(55 + p * 8);
  if (p > 4.5 && p <= 7) return clamp(95 - (p - 4.5) * 10);
  if (p > 7 && p <= 9.5) return clamp(55 - (p - 7) * 12);
  if (p > 9.5) return 15;
  if (p >= 0 && p < 1) return clamp(35 + p * 15);
  return clamp(25 + p * 5, 5, 40);
}

function scoreEma20Distance(dist) {
  if (dist == null) return 50;
  const p = dist * 100;
  if (p >= 0 && p <= 3) return clamp(60 + p * 10);
  if (p > 3 && p <= 8) return clamp(90 - (p - 3) * 10);
  if (p > 8 && p <= 15) return clamp(40 - (p - 8) * 4);
  if (p > 15) return 10;
  if (p < 0 && p >= -3) return clamp(45 + p * 3);
  return 20;
}

function scoreLimitProximityPenalty(ctx) {
  if (ctx.limitUpLocked) return 0;
  if (ctx.nearLimitUp) return 8;
  const pct = ctx.pctChg;
  if (pct != null && pct >= ctx.limitPct - 0.005) return 5;
  return 100;
}

function computeEarlySignalScore(row, ctx = {}) {
  const indicators = ctx.indicators || row.indicators || {};
  const sectorHeat = num(ctx.sectorHeat, num(row.sector_heat, 50));
  const vr = num(row.volume_ratio, num(indicators.volume_ratio, 0));
  const dist = num(ctx.priceDistanceFromEma20, priceDistanceFromEma20(indicators));
  const pct1d = num(ctx.recentReturn1d, ctx.pctChg);

  const components = {
    volume_ratio: round(scoreVolumeRatioEarly(vr), 1),
    turnover_amplification: round(scoreTurnoverAmplification(row, indicators), 1),
    sector_heat: round(sectorHeat, 1),
    recent_return_1d: round(scoreModerateDailyMove(pct1d), 1),
    ema20_distance: round(scoreEma20Distance(dist), 1),
    limit_proximity: round(scoreLimitProximityPenalty(ctx), 1)
  };

  const weighted =
    components.volume_ratio * 0.25 +
    components.turnover_amplification * 0.2 +
    components.sector_heat * 0.2 +
    components.recent_return_1d * 0.15 +
    components.ema20_distance * 0.1 +
    components.limit_proximity * 0.1;

  return {
    early_signal_score: round(clamp(weighted), 1),
    early_signal_components: components
  };
}

function computeChaseRiskScore(row, ctx = {}) {
  const indicators = ctx.indicators || row.indicators || {};
  const pct1d = num(ctx.pctChg, 0);
  const ret5d = num(row.recent_return_5d, num(indicators.recent_return_5d, 0));
  const dist = num(ctx.priceDistanceFromEma20, priceDistanceFromEma20(indicators));
  const vr = num(row.volume_ratio, num(indicators.volume_ratio, 0));
  const vol = num(indicators.volatility, num(row.volatility, 0));
  const atrPct = num(indicators.atr_pct, null);
  const shadow = num(ctx.upperShadowRatio, 0);

  let score = 0;
  const drivers = [];

  if (ctx.limitUpLocked) {
    score += 45;
    drivers.push("limit_up_locked");
  } else if (ctx.nearLimitUp) {
    score += 35;
    drivers.push("near_limit_up");
  }

  const p1 = pct1d * 100;
  if (p1 >= 9.5) {
    score += 40;
    drivers.push("daily_gain_extreme");
    drivers.push("intraday_chase_blocked");
  } else if (p1 >= 8) {
    score += 40;
    drivers.push("daily_gain_very_high");
    drivers.push("intraday_chase_high");
  } else if (p1 >= 7) {
    score += 32;
    drivers.push("daily_gain_high");
  } else if (p1 >= 5) {
    score += 16;
    drivers.push("daily_gain_elevated");
  }

  const r5 = ret5d * 100;
  if (r5 >= 25) {
    score += 20;
    drivers.push("return_5d_extreme");
  } else if (r5 >= 15) {
    score += 14;
    drivers.push("return_5d_high");
  } else if (r5 >= 10) {
    score += 8;
    drivers.push("return_5d_elevated");
  }

  if (dist != null) {
    const dp = dist * 100;
    if (dp >= 15) {
      score += 18;
      drivers.push("far_above_ema20");
    } else if (dp >= 8) {
      score += 12;
      drivers.push("extended_above_ema20");
    }
  }

  if (vr >= 4) {
    score += 15;
    drivers.push("volume_ratio_extreme");
  } else if (vr >= 3) {
    score += 10;
    drivers.push("volume_ratio_high");
  }

  if (vol >= 0.04 || (atrPct != null && atrPct >= 0.05)) {
    score += 8;
    drivers.push("volatility_elevated");
  }

  if (shadow >= 0.03 && vr >= 1.8) {
    score += 12;
    drivers.push("high_volume_upper_shadow");
  }

  return {
    chase_risk_score: round(clamp(score), 1),
    chase_risk_drivers: [...new Set(drivers)]
  };
}

function resolveChaseRiskLevel(chaseRiskScore, ctx = {}) {
  if (ctx.limitUpLocked) return "limit_up_blocked";
  if (chaseRiskScore >= 60) return "high";
  if (chaseRiskScore >= 40) return "medium";
  return "low";
}

function isRejectedStage(row) {
  if (row.skipped) return true;
  if (row.factor_hard_reject || row.factor_acceptance?.hard_reject) return true;
  const dq = num(row.data_quality?.score ?? row.data_quality_score, 100);
  if (dq < 60) return true;
  if (num(row.risk_score, 100) < 45) return true;
  if (num(row.liquidity_weight, 1) < 0.35) return true;
  return false;
}

function resolveCandidateStage(row) {
  if (isRejectedStage(row)) return "rejected";

  const finalScore = num(row.final_score, 0);
  const earlyScore = num(row.early_signal_score, 0);
  const chaseScore = num(row.chase_risk_score, 0);
  const chaseLevel = row.chase_risk_level || resolveChaseRiskLevel(chaseScore, row);
  const rq = num(row.research_quality_score, 50);
  const emaDistPct = num(row.price_distance_from_ema20, 0);

  if (chaseLevel === "limit_up_blocked" || chaseLevel === "high") {
    if (finalScore >= 55 || earlyScore >= 55) return "extended";
  }

  if (chaseLevel === "medium" || chaseScore >= 40) {
    if (finalScore >= 55 || earlyScore >= 55) return "extended";
  }

  if (emaDistPct >= 8 && (finalScore >= 55 || earlyScore >= 52)) {
    if (chaseLevel !== "low" || chaseScore >= 35 || emaDistPct >= 10) return "extended";
  }

  if (earlyScore >= 58 && finalScore < 65 && chaseLevel === "low") {
    return "early_watch";
  }

  if (finalScore >= 62 && rq >= 45 && chaseLevel === "low" && chaseScore < 40 && emaDistPct < 8) {
    return "confirmation";
  }

  if (finalScore >= 70 && chaseScore >= 55) return "extended";

  if (earlyScore >= 52 && finalScore < 60 && chaseLevel === "low") return "early_watch";

  if (finalScore >= 58 && chaseLevel === "low" && chaseScore < 35 && emaDistPct < 8) return "confirmation";

  if (chaseScore >= 60) return "extended";

  return finalScore >= 55 && chaseLevel === "low" && emaDistPct < 8 ? "confirmation" : "early_watch";
}

function resolveScanDisplaySignal(row) {
  const chaseLevel = row.chase_risk_level;
  const chaseScore = num(row.chase_risk_score, 0);
  const stage = row.candidate_stage;
  const raw = String(row.signal || "HOLD").toUpperCase();

  if (chaseLevel === "limit_up_blocked") return "BLOCKED";
  if (stage === "extended" || chaseLevel === "high" || chaseScore >= 55) return "WATCH";
  if (stage === "early_watch") return "WATCH";
  if (raw === "SELL") return "SELL";
  if (raw === "BUY" && stage === "confirmation" && chaseLevel === "low") return "BUY";
  return raw === "BUY" ? "WATCH" : raw || "HOLD";
}

function applyScanDisplaySemantics(row) {
  if (!row || row.skipped) return row;
  const displaySignal = resolveScanDisplaySignal(row);
  return {
    ...row,
    signal_raw: row.signal_raw ?? row.signal ?? null,
    signal: displaySignal
  };
}

function applyScanDisplaySemanticsToRows(rows) {
  return (rows || []).map((row) => applyScanDisplaySemantics(row));
}

function buildSectorHeatMap(rows) {
  const bySector = new Map();
  for (const row of rows || []) {
    if (row?.skipped) continue;
    const sector = row.sector || row.industry || "unknown";
    if (!bySector.has(sector)) bySector.set(sector, []);
    bySector.get(sector).push(row);
  }
  const heatMap = new Map();
  for (const [sector, list] of bySector) {
    if (list.length < 2) {
      heatMap.set(sector, 50);
      continue;
    }
    let active = 0;
    for (const r of list) {
      const vr = num(r.volume_ratio, 0);
      const pct = normalizePctChg(r.pct_chg);
      if (vr >= 1.15 && (pct == null || pct > 0)) active += 1;
    }
    heatMap.set(sector, clamp(Math.round(28 + (active / list.length) * 72), 0, 100));
  }
  return heatMap;
}

function enrichRowSignalStages(row, ctx = {}) {
  if (!row || row.skipped) {
    return {
      ...row,
      early_signal_score: null,
      chase_risk_score: null,
      chase_risk_level: null,
      candidate_stage: "rejected"
    };
  }

  const indicators = row.indicators || ctx.indicators || {};
  const bars = ctx.bars || null;
  const item = ctx.item || { symbol: row.symbol, name: row.name, pct_chg: row.pct_chg };
  const limit = limitContext(bars, item);
  const pctChg = resolvePctChg(row, item, bars);
  const ret1d = recentReturn1d(bars) ?? pctChg;
  const dist = priceDistanceFromEma20(indicators);
  const lastBar = bars?.length ? bars[bars.length - 1] : null;
  const sector = row.sector || row.industry || "unknown";
  const sectorHeat = num(ctx.sectorHeatMap?.get(sector), num(row.sector_heat, 50));

  const stageCtx = {
    indicators,
    sectorHeat,
    priceDistanceFromEma20: dist,
    recentReturn1d: ret1d,
    pctChg,
    upperShadowRatio: lastBar ? upperShadowRatio(lastBar) : null,
    ...limit
  };

  const early = computeEarlySignalScore(row, stageCtx);
  const chase = computeChaseRiskScore(row, stageCtx);
  const chaseLevel = resolveChaseRiskLevel(chase.chase_risk_score, stageCtx);

  const enriched = {
    ...row,
    pct_chg: pctChg != null ? round(pctChg * 100, 2) : row.pct_chg ?? null,
    price_distance_from_ema20: dist != null ? round(dist * 100, 2) : null,
    sector_heat: sectorHeat,
    early_signal_score: early.early_signal_score,
    early_signal_components: early.early_signal_components,
    chase_risk_score: chase.chase_risk_score,
    chase_risk_drivers: chase.chase_risk_drivers,
    chase_risk_level: chaseLevel,
    limit_up_locked: limit.limitUpLocked === true
  };
  enriched.candidate_stage = resolveCandidateStage(enriched);
  return enriched;
}

function augmentRowsWithSignalStages(rows, options = {}) {
  const barCache = options.barCache || null;
  const heatMap = buildSectorHeatMap(rows);
  return (rows || []).map((row) => {
    const ctx = {
      sectorHeatMap: heatMap,
      bars: barCache?.get?.(row.symbol)?.bars || options.barsBySymbol?.[row.symbol] || null,
      item: options.itemBySymbol?.[row.symbol] || { symbol: row.symbol, name: row.name, pct_chg: row.pct_chg }
    };
    return enrichRowSignalStages(row, ctx);
  });
}

function pickStageRows(rows, stage, sortField, limit = 8) {
  const filtered = (rows || []).filter((r) => !r.skipped && r.candidate_stage === stage);
  filtered.sort((a, b) => {
    const primary = num(b[sortField], 0) - num(a[sortField], 0);
    if (primary !== 0) return primary;
    return num(b.attention_score, 0) - num(a.attention_score, 0);
  });
  return filtered.slice(0, limit);
}

function buildStageCandidateLists(rows, options = {}) {
  const limit = Number(options.limit ?? options.topN ?? 8) || 8;
  return {
    confirmation_candidates: pickStageRows(rows, "confirmation", "final_score", limit),
    early_watch_candidates: pickStageRows(rows, "early_watch", "early_signal_score", limit),
    extended_candidates: pickStageRows(rows, "extended", "chase_risk_score", limit)
  };
}

function resolveStageNextTool(row) {
  const stage = row.candidate_stage;
  const chase = row.chase_risk_level;
  if (chase === "limit_up_blocked" || chase === "high" || stage === "extended") {
    return "wait_for_pullback";
  }
  if (stage === "early_watch") {
    return num(row.final_score, 0) >= 58 ? "alpha_research" : "mtf_signal";
  }
  if (stage === "confirmation") {
    return chase === "medium" ? "mtf_signal" : "alpha_research";
  }
  return "alpha_research";
}

function buildWhyNotBuyNow(row) {
  const reasons = [];
  const chase = row.chase_risk_level;
  if (chase === "limit_up_blocked") reasons.push("涨停封板，无法追入，仅可观察");
  else if (chase === "high") reasons.push("追高风险高，不宜当日介入");
  if (num(row.chase_risk_score, 0) >= 55) reasons.push(`chase_risk_score=${row.chase_risk_score}`);
  if (num(row.recent_return_5d, 0) * 100 >= 12) reasons.push("5日涨幅已大，趋势或已走一段");
  if (num(row.price_distance_from_ema20, 0) >= 8) reasons.push("价格远离EMA20，扩展过高");
  if (row.candidate_stage === "early_watch") reasons.push("早期异动，趋势尚未确认");
  if (row.candidate_stage === "extended") reasons.push("已异动延伸，等待回撤/次日确认");
  if (!reasons.length) reasons.push("scan 输出仅为研究排序，不是买入建议");
  return [...new Set(reasons)].slice(0, 5);
}

module.exports = {
  normalizePctChg,
  computeEarlySignalScore,
  computeChaseRiskScore,
  resolveChaseRiskLevel,
  resolveCandidateStage,
  resolveScanDisplaySignal,
  applyScanDisplaySemantics,
  applyScanDisplaySemanticsToRows,
  buildSectorHeatMap,
  enrichRowSignalStages,
  augmentRowsWithSignalStages,
  buildStageCandidateLists,
  resolveStageNextTool,
  buildWhyNotBuyNow,
  isRejectedStage
};
