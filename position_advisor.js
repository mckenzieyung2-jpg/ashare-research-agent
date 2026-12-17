const config = require("./config.json");
const { getSignal } = require("./signal_engine");
const { buildMultiTimeframeSignal } = require("./multi_timeframe_signal");
const { getSentiment } = require("./sentiment_engine");
const {
  getLatestBarWithSource,
  resolveSymbolData,
  resolveSymbolBarsForRange,
  addCalendarDays,
  calendarTodayYmd
} = require("./data_provider");
const { allocatePortfolio } = require("./portfolio_allocator");
const { isLimitUpLocked, isLimitDownLocked } = require("./a_share_limits");
const { computeIndicators } = require("./scanner_indicators");
const { runPoolConcurrent } = require("./agent_summary");
const { buildDualTrackSnapshot, buildSectorRiskReminders, buildMergedSectorDistribution, OWNER_HUMAN } = require("./dual_drive_coordinator");
const { shouldSuppressBuy, resolveCompositeRegimeFromBars } = require("./research/regime_gate");
const research = require("./research");
const { fetchDecisionContext, fusePositionDecision } = require("./worldlens_adapter");

const LIQUIDITY_WARN_PREFIX = "【风控拦截：该股流动性截断，无法达成交易】";
const alphaResearchCache = new Map();

function round(v, d = 4) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(d));
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function getAlphaCacheTtlMs() {
  const pa = (config.alpha_research || {}).position_advice || {};
  const ttl = Number(pa.cache_ttl_ms);
  if (Number.isFinite(ttl) && ttl > 0) return ttl;
  const ttlMin = Number(pa.cache_ttl_minutes);
  if (Number.isFinite(ttlMin) && ttlMin > 0) return ttlMin * 60 * 1000;
  return 60 * 60 * 1000;
}

function alphaCacheKey(symbol, endDate, factorStyle, mode) {
  return `${symbol}|${endDate}|${factorStyle}|${mode}`;
}

function buildPositionIndicators(bars) {
  const ind = computeIndicators(bars || []);
  const vol = ind.volatility;
  const atrPct =
    Number.isFinite(ind.atr) && Number.isFinite(ind.close) && ind.close > 0
      ? Math.max(ind.atr / ind.close, 0.003)
      : vol;
  return {
    close: ind.close,
    atr: ind.atr,
    atr_pct: round(atrPct, 6),
    volatility: round(vol, 6)
  };
}

function collectAlphaTags(alpha) {
  if (!alpha || typeof alpha !== "object") return [];
  const tags = [];
  if (alpha.overfit?.warning) tags.push(String(alpha.overfit.warning));
  if (alpha.robustness?.verdict === "unstable_sign") tags.push("unstable_ic_sign");
  if (alpha.robustness?.verdict === "unstable_segment" || alpha.robustness?.verdict === "large_ic_drift") {
    tags.push("unstable_ic_segment");
  }
  if (alpha.overfit?.usable && Number(alpha.overfit.abs_ic_train_minus_test) > 0.08) {
    tags.push("large_train_test_ic_gap");
  }
  return [...new Set(tags)];
}

function resolveAlphaResearchMode(pa = {}) {
  const mode = String(pa.mode || "lite").toLowerCase();
  return mode === "full" ? "full" : "lite";
}

function computeAlphaForPositionSymbol(symbol) {
  const ar = config.alpha_research || {};
  const pa = ar.position_advice || {};
  if (!pa.enabled) return null;

  const latest = getLatestBarWithSource(symbol);
  const endDate =
    String(latest?.bar?.date || "").slice(0, 10) || calendarTodayYmd();
  const days = Number(pa.lookback_calendar_days || 400);
  const startDate = addCalendarDays(endDate, -days);
  const style = String(pa.factor_style || "scanner").toLowerCase();
  const mode = resolveAlphaResearchMode(pa);
  const cacheKey = alphaCacheKey(symbol, endDate, style, mode);
  const ttlMs = getAlphaCacheTtlMs();
  const cached = alphaResearchCache.get(cacheKey);
  if (cached && Date.now() - cached.fetched_at < ttlMs) {
    return { ...cached.payload, cache_hit: true };
  }

  try {
    const { bars, source } = resolveSymbolBarsForRange(symbol, startDate, endDate, { useCase: "backtest" });
    if (!bars.length) {
      return { error: "no_bars", start_date: startDate, end_date: endDate, cache_hit: false };
    }
    const fv = research.resolveFactorSeries(bars, style);
    const forwardHorizon = Number(ar.forward_horizon || 5);
    const bundle =
      mode === "full"
        ? research.runAlphaResearchBundle(bars, fv, { config: ar, forward_horizon: forwardHorizon })
        : research.runAlphaResearchLite(bars, fv, { config: ar, forward_horizon: forwardHorizon });
    const payload = {
      mode,
      factor_style: style,
      data_source: source,
      date_range: { start_date: startDate, end_date: endDate },
      alpha_research: bundle,
      cache_hit: false
    };
    alphaResearchCache.set(cacheKey, { fetched_at: Date.now(), payload });
    return payload;
  } catch (e) {
    return { error: e.message, start_date: startDate, end_date: endDate, cache_hit: false };
  }
}

function signalActionScore(action) {
  if (action === "BUY") return 45;
  if (action === "SELL") return -55;
  return 0;
}

function mtfDirectionScore(mtf) {
  const direction = Number(mtf?.market_signal?.signal_direction);
  if (Number.isFinite(direction)) {
    return round(direction >= 0 ? direction * 45 : direction * 55, 2);
  }
  return signalActionScore(mtf?.action || "HOLD");
}

function mapDecisionScoreToAction(score) {
  if (score <= -60) return "REDUCE_OR_EXIT";
  if (score <= -25) return "REDUCE_RISK";
  if (score <= 15) return "HOLD_OBSERVE";
  if (score <= 45) return "HOLD_WAIT_CONFIRM";
  return "HOLD_OR_ADD_ON_PULLBACK";
}

function decideAction({ signal, mtf, sentiment, qualityScore, alphaTags = [], marketRegime = null, worldlensContext = null }) {
  const s = signal?.action || "HOLD";
  const m = mtf?.action || "HOLD";
  const mtfEntryTriggered = mtf?.execution_state?.entry_state === "TRIGGERED";
  const mtfExitTriggered = mtf?.execution_state?.exit_state === "TRIGGERED";
  const sentimentScore = Number(sentiment?.sentiment_score || 0);
  const regimeLabel = typeof marketRegime === "string" ? marketRegime : marketRegime?.regime;

  const trendScore = round(signalActionScore(s) * 0.35 + mtfDirectionScore(mtf) * 0.65, 2);
  const sentimentComponent = round(clamp(sentimentScore, -1, 1) * 40, 2);

  let riskScore = 0;
  if (qualityScore < 70) riskScore -= 35;
  if (qualityScore < 60) riskScore -= 15;

  let alphaScore = 0;
  if (alphaTags.includes("train_much_stronger_than_test_abs_ic") || alphaTags.includes("ic_sign_flip_out_of_sample")) {
    alphaScore -= 20;
  }
  if (alphaTags.includes("unstable_ic_sign")) alphaScore -= 25;
  if (alphaTags.includes("unstable_ic_segment") || alphaTags.includes("large_train_test_ic_gap")) alphaScore -= 12;

  let regimeScore = 0;
  if (shouldSuppressBuy(regimeLabel || marketRegime)) regimeScore -= 40;
  if (regimeLabel === "high_vol_down") regimeScore -= 15;

  const baseFinalDecisionScore = round(
    trendScore * 0.35 +
      sentimentComponent * 0.15 +
      riskScore * 0.2 +
      alphaScore * 0.15 +
      regimeScore * 0.15,
    2
  );
  const fused = fusePositionDecision(baseFinalDecisionScore, worldlensContext);
  const finalDecisionScore = fused.final_decision_score;

  const decisionComponents = {
    risk_score: riskScore,
    trend_score: trendScore,
    sentiment_score: sentimentComponent,
    alpha_score: alphaScore,
    regime_score: regimeScore,
    base_final_decision_score: baseFinalDecisionScore,
    final_decision_score: finalDecisionScore,
    worldlens_signed: fused.worldlens_signed ?? null,
    worldlens_weight_applied: fused.worldlens_weight_applied,
    worldlens_activation_status: worldlensContext?.activation?.status || "unavailable"
  };

  let action = mapDecisionScoreToAction(finalDecisionScore);

  if (s === "SELL" || m === "SELL" || mtfExitTriggered) {
    action = "REDUCE_OR_EXIT";
    decisionComponents.hard_rule = "sell_signal_priority";
  } else if (qualityScore < 70) {
    if (action === "HOLD_OR_ADD_ON_PULLBACK" || action === "HOLD_WAIT_CONFIRM" || action === "HOLD_OBSERVE") {
      action = "REDUCE_RISK";
    }
    decisionComponents.hard_rule = "data_quality_below_70";
  }

  if (shouldSuppressBuy(regimeLabel || marketRegime)) {
    if (action === "HOLD_OR_ADD_ON_PULLBACK") action = "HOLD_WAIT_CONFIRM";
    if ((m === "BUY" || mtfEntryTriggered) && s === "BUY" && action !== "REDUCE_OR_EXIT" && action !== "REDUCE_RISK") {
      action = "HOLD_WAIT_CONFIRM";
    }
    decisionComponents.hard_rule = decisionComponents.hard_rule || "high_vol_down_buy_suppressed";
  }

  if (
    alphaTags.includes("unstable_ic_sign") &&
    (m === "BUY" || mtfEntryTriggered) &&
    s === "BUY" &&
    sentimentScore <= 0.15 &&
    action === "HOLD_OR_ADD_ON_PULLBACK"
  ) {
    action = "HOLD_WAIT_CONFIRM";
  }

  return { action, decision_components: decisionComponents };
}

function lotRoundShares(rawShares, lot = 100) {
  if (!Number.isFinite(rawShares)) return 0;
  if (rawShares >= 0) return Math.floor(rawShares / lot) * lot;
  return -Math.floor(Math.abs(rawShares) / lot) * lot;
}

function resolvePrevCloseForBar(latestResolved, bar) {
  if (!bar) return null;
  if (Number.isFinite(bar.prev_close) && bar.prev_close > 0) return bar.prev_close;
  const bars = latestResolved?.bars || [];
  if (bars.length >= 2) {
    const sorted = bars.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const idx = sorted.findIndex((b) => String(b.date).slice(0, 10) === String(bar.date).slice(0, 10));
    if (idx > 0 && Number.isFinite(sorted[idx - 1].close)) return sorted[idx - 1].close;
  }
  if (Number.isFinite(bar.open) && bar.open > 0) return bar.open;
  return Number.isFinite(bar.close) ? bar.close : null;
}

function suggestsBuyAction(row, actionSheet) {
  if (row.suggested_action === "HOLD_OR_ADD_ON_PULLBACK") return true;
  return /买入/.test(String(actionSheet.order_suggestion || ""));
}

function suggestsSellAction(row, actionSheet) {
  if (row.suggested_action === "REDUCE_OR_EXIT" || row.suggested_action === "REDUCE_RISK") return true;
  return /卖出/.test(String(actionSheet.order_suggestion || ""));
}

function applyLiquidityTruncationWarning(row, actionSheet) {
  const bar = row.latest_bar;
  const prevClose = row.prev_close;
  const warnings = [];
  if (!bar || !Number.isFinite(prevClose)) {
    return { actionSheet, warnings };
  }

  const wantsBuy = suggestsBuyAction(row, actionSheet);
  const wantsSell = suggestsSellAction(row, actionSheet);
  let blocked = false;

  if (wantsBuy && isLimitUpLocked(bar, prevClose, row.symbol, row.symbol_name)) {
    warnings.push({
      code: "limit_up_locked",
      symbol: row.symbol,
      side: "BUY",
      message: `${LIQUIDITY_WARN_PREFIX}（涨停锁定，无法买入）`
    });
    blocked = true;
  }
  if (wantsSell && isLimitDownLocked(bar, prevClose, row.symbol, row.symbol_name)) {
    warnings.push({
      code: "limit_down_locked",
      symbol: row.symbol,
      side: "SELL",
      message: `${LIQUIDITY_WARN_PREFIX}（跌停锁定，无法卖出）`
    });
    blocked = true;
  }
  if (!blocked) {
    return { actionSheet, warnings };
  }

  const warnText = warnings.map((w) => w.message).join("；");
  return {
    actionSheet: {
      ...actionSheet,
      action_cn: `${LIQUIDITY_WARN_PREFIX}${actionSheet.action_cn}`,
      risk_note: `${actionSheet.risk_note}；${warnText}`,
      warnings
    },
    warnings
  };
}

function toChineseActionPlan(row) {
  const symbol = row.symbol;
  const price = Number(row.last_price || row.avg_price || 0);
  const shares = Number(row.shares || 0);
  const lotSize = 100;
  const totalEquity = Number(row.total_equity || 0);
  const targetMarketValue = totalEquity * Number(row.target_equity_weight || 0);
  const deltaValue = targetMarketValue - Number(row.market_value || 0);
  const targetShares = lotRoundShares(deltaValue / Math.max(price, 1e-6), lotSize);
  const trigger = [];
  if (row.signal === "SELL" || row.mtf_signal === "SELL") {
    trigger.push("技术信号偏弱，优先执行减仓");
  }
  if ((row.data_quality_score || 0) < 70) {
    trigger.push("数据质量偏低，先降风险再观察");
  }
  if (row.sentiment_score < -0.1) {
    trigger.push("情绪偏负面，避免逆势加仓");
  }
  if (Array.isArray(row.alpha_tags) && row.alpha_tags.length) {
    trigger.push(`Alpha 研究提示：${row.alpha_tags.slice(0, 2).join("；")}`);
  }
  if (!trigger.length) {
    trigger.push("信号中性，按目标权重小步调仓");
  }

  let actionCn = "继续持有观察";
  let urgency = "中";
  let orderSuggestion = "暂不下单";
  if (row.suggested_action === "REDUCE_OR_EXIT") {
    actionCn = "建议减仓";
    urgency = "高";
    if (targetShares < 0) {
      orderSuggestion = `建议卖出 ${Math.abs(targetShares)} 股（约 ${(Math.abs(targetShares) * price).toFixed(2)} 元）`;
    } else {
      const fallback = Math.max(100, lotRoundShares(shares * 0.2, lotSize));
      orderSuggestion = `建议先卖出 ${fallback} 股作为风险控制`;
    }
  } else if (row.suggested_action === "HOLD_OR_ADD_ON_PULLBACK") {
    actionCn = "持有为主，回踩再加仓";
    urgency = "中";
    if (targetShares > 0) {
      orderSuggestion = `若回踩支撑，分批买入 ${targetShares} 股（约 ${(targetShares * price).toFixed(2)} 元）`;
    }
  } else if (row.suggested_action === "HOLD_WAIT_CONFIRM") {
    actionCn = "持有等待确认";
    urgency = "中";
    orderSuggestion = "等待下一交易日确认后再决定加减仓";
  } else if (row.suggested_action === "REDUCE_RISK") {
    actionCn = "先降风险仓位";
    urgency = "高";
    const fallback = Math.max(100, lotRoundShares(shares * 0.3, lotSize));
    orderSuggestion = `建议卖出 ${fallback} 股，降低不确定性风险`;
  }

  const baseSheet = {
    action_cn: actionCn,
    urgency,
    order_suggestion: orderSuggestion,
    execution_triggers: trigger,
    review_window: "1-3个交易日复核",
    risk_note: `当前总权益仓位 ${((row.current_equity_weight || 0) * 100).toFixed(2)}%，目标 ${((row.target_equity_weight || 0) * 100).toFixed(2)}%（symbol=${symbol}）`,
    estimated_price_ref: Number.isFinite(price) ? Number(price.toFixed(4)) : null
  };

  const { actionSheet, warnings } = applyLiquidityTruncationWarning(row, baseSheet);
  return {
    ...actionSheet,
    warnings: warnings.length ? warnings : actionSheet.warnings || []
  };
}

async function buildPositionAdvice() {
  const dualTrack = buildDualTrackSnapshot();
  const state = dualTrack.human_state;
  const symbols = Object.keys(state.positions || {});
  const prepRows = [];

  for (const symbol of symbols) {
    const pos = state.positions[symbol];
    const latest = getLatestBarWithSource(symbol);
    const signal = getSignal(symbol);
    const mtf = buildMultiTimeframeSignal(symbol);
    const hist = resolveSymbolData(symbol, 80, { useCase: "signal" });
    const indicatorPack = buildPositionIndicators(hist.bars || []);
    const marketValue = (latest?.bar?.close || pos.avgPrice) * pos.shares;
    const pnlPct = pos.avgPrice > 0 ? (((latest?.bar?.close || pos.avgPrice) - pos.avgPrice) / pos.avgPrice) * 100 : 0;
    const qualityScore = Number(hist.quality?.score || 70);
    const alphaBlock = computeAlphaForPositionSymbol(symbol);
    const alphaTags = collectAlphaTags(alphaBlock?.alpha_research);
    const latestBar = latest?.bar || null;
    prepRows.push({
      symbol,
      pos,
      latest,
      signal,
      mtf,
      hist,
      indicatorPack,
      marketValue,
      pnlPct,
      qualityScore,
      alphaBlock,
      alphaTags,
      latestBar,
      worldlensContext: fetchDecisionContext({ symbol, industry: hist.sector || null, output_mode: "compact" })
    });
  }

  const sentimentRows = await runPoolConcurrent(symbols, 5, async (symbol) => {
    try {
      return await getSentiment(symbol);
    } catch (e) {
      return {
        sentiment_score: 0,
        sentiment_label: "neutral",
        error: e.message || String(e)
      };
    }
  });
  const sentimentBySymbol = new Map(symbols.map((sym, i) => [sym, sentimentRows[i]]));

  let marketRegime = { regime: "unknown" };
  try {
    const benchmark = config.regime_gate?.benchmark_symbol || "000001.SZ";
    const endDate = calendarTodayYmd();
    const startDate = addCalendarDays(endDate, -120);
    const { bars } = resolveSymbolBarsForRange(benchmark, startDate, endDate, { useCase: "backtest" });
    marketRegime = resolveCompositeRegimeFromBars(bars || []);
  } catch (_) {
    marketRegime = { regime: "unknown" };
  }

  const rows = prepRows.map((item) => {
    const sentiment = sentimentBySymbol.get(item.symbol) || {};
    const decision = decideAction({
      signal: item.signal,
      mtf: item.mtf,
      sentiment,
      qualityScore: item.qualityScore,
      alphaTags: item.alphaTags,
      marketRegime,
      worldlensContext: item.worldlensContext
    });
    return {
      symbol: item.symbol,
      owner: OWNER_HUMAN,
      symbol_name: item.latestBar?.name || item.symbol,
      shares: item.pos.shares,
      avg_price: item.pos.avgPrice,
      last_price: item.latest?.bar?.close || null,
      latest_bar: item.latestBar,
      prev_close: resolvePrevCloseForBar(item.latest, item.latestBar),
      market_value: round(item.marketValue, 2),
      pnl_pct: round(item.pnlPct, 4),
      source: item.latest?.source || item.hist.source || "unknown",
      signal: item.signal.action,
      mtf_signal: item.mtf.action,
      mtf_execution_state: item.mtf.execution_state || null,
      mtf_market_signal: item.mtf.market_signal || null,
      sentiment_score: sentiment.sentiment_score,
      data_quality_score: item.hist.quality?.score ?? null,
      suggested_action: decision.action,
      decision_components: decision.decision_components,
      worldlens: item.worldlensContext,
      reasons: [
        `signal=${item.signal.action}`,
        `mtf_legacy=${item.mtf.action}`,
        `mtf_entry_state=${item.mtf.execution_state?.entry_state || "legacy"}`,
        `mtf_exit_state=${item.mtf.execution_state?.exit_state || "legacy"}`,
        `sentiment=${sentiment.sentiment_label || "n/a"}(${sentiment.sentiment_score})`,
        `data_quality=${item.qualityScore}`,
        `decision_score=${decision.decision_components.final_decision_score}`
      ],
      indicators: item.indicatorPack,
      alpha_research_position: item.alphaBlock,
      alpha_tags: item.alphaTags
    };
  });

  const totalMarketValue = rows.reduce((a, b) => a + (b.market_value || 0), 0);
  const totalEquity = state.cash + totalMarketValue;
  const withWeights = rows.map((r) => ({
    ...r,
    total_equity: round(totalEquity, 2),
    current_weight: totalMarketValue > 0 ? round(r.market_value / totalMarketValue, 6) : 0,
    current_equity_weight: totalEquity > 0 ? round(r.market_value / totalEquity, 6) : 0,
    name: r.symbol
  }));
  const target = allocatePortfolio(
    withWeights.map((r) => {
      const prep = prepRows.find((p) => p.symbol === r.symbol);
      return {
        symbol: r.symbol,
        name: r.symbol,
        sector: prep?.hist?.sector || null,
        indicators: r.indicators,
        data_quality_score: r.data_quality_score,
        _bars: prep?.hist?.bars || null
      };
    })
  );

  const targetMap = new Map((target.weights || []).map((w) => [w.symbol, w.weight]));
  const adviceRows = withWeights
    .map((r) => {
      const targetEquityWeight = targetMap.get(r.symbol) ?? 0;
      return {
        ...r,
        target_equity_weight: targetEquityWeight,
        target_weight: targetEquityWeight,
        rebalance_delta: round(targetEquityWeight - (r.current_equity_weight || 0), 6)
      };
    })
    .map((row) => ({
      ...row,
      action_sheet_cn: toChineseActionPlan(row)
    }));

  const positionWarnings = adviceRows.flatMap((r) => r.action_sheet_cn.warnings || []);
  const sectorRiskReminders = buildSectorRiskReminders(dualTrack);

  return {
    simulation_only: true,
    banner: "BACKTEST / RESEARCH ONLY",
    advice: "NOT FINANCIAL ADVICE",
    dual_track: {
      human_cash: dualTrack.human_cash,
      agent_incubated_cash: dualTrack.agent_incubated_cash,
      human_position_count: Object.keys(dualTrack.human_real_positions).length,
      agent_position_count: Object.keys(dualTrack.agent_incubated_positions).length,
      merged_sector_distribution: buildMergedSectorDistribution(dualTrack)
    },
    portfolio: {
      cash: state.cash,
      agent_incubated_cash: dualTrack.agent_incubated_cash,
      position_count: symbols.length,
      position_market_value: round(totalMarketValue, 2),
      total_equity: round(totalEquity, 2)
    },
    allocation_mode: target.allocation_mode,
    allocated_weight_sum: target.allocated_weight_sum,
    remainder_cash_weight: target.remainder_cash_weight,
    portfolio_risk: target.portfolio_risk,
    concentration_warning: target.concentration_warning,
    allocation_reason: target.allocation_reason || [],
    market_regime: marketRegime,
    regime_risk_hints: require("./research/regime_gate").regimeScanHints(marketRegime),
    sector_risk_reminders: sectorRiskReminders,
    position_warnings: positionWarnings,
    action_summary_cn: adviceRows.map((r) => ({
      symbol: r.symbol,
      action_cn: r.action_sheet_cn.action_cn,
      order_suggestion: r.action_sheet_cn.order_suggestion,
      urgency: r.action_sheet_cn.urgency,
      warnings: r.action_sheet_cn.warnings || []
    })),
    positions: adviceRows
  };
}

module.exports = {
  buildPositionAdvice,
  decideAction,
  computeAlphaForPositionSymbol
};

