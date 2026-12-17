const fs = require("fs");
const path = require("path");
const { writeJsonAtomic } = require("./atomic_json_store");
const { runtimePath } = require("./runtime_paths");
const config = require("./config.json");
const { resolveSymbolBarsForRange } = require("./data_provider");
const { checkRisk } = require("./risk_governor");
const { calcRoundTripStats } = require("./strategy_review");
const { getStrategySignal, getStrategyNames } = require("./strategies");
const { buildExtendedMetrics } = require("./backtest_metrics");
const {
  checkLiquidityForOrder,
  normalizePosition,
  unlockPositionsForNewDay,
  applyBuyToPosition,
  applySellToPosition
} = require("./a_share_limits");
const { resolveCompositeRegimeFromBars, resolveRegimeGateConfig } = require("./research/regime_gate");
const { buildIndicatorCache, buildDateIndex } = require("./indicator_cache");
const { resolveParameterSet, parameterHash } = require("./parameter_registry");
const {
  createDecisionTraceRecorder,
  buildSignalFunnel,
  buildDecisionTracePreview,
  DECISION_TRACE_SCHEMA
} = require("./backtest_decision_trace");
const {
  FILL_MATCHING,
  resolveFillPrice,
  fillRuleForMatching,
  resolveFillMatching
} = require("./fill_matching");

const LOT = () => config.min_lot_size;
const EQUITY_CURVE_PATH = runtimePath("backtest", "equity_curve.json");

function parseYmd(s) {
  const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error("Dates must be YYYY-MM-DD");
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function listTradingDaysInRange(allBars, startDate, endDate) {
  const s = startDate.slice(0, 10);
  const e = endDate.slice(0, 10);
  const set = new Set();
  for (const b of allBars) {
    if (b.date >= s && b.date <= e) set.add(b.date);
  }
  return Array.from(set).sort();
}

function markToMarket(state, symbol, closePrice) {
  const p = state.positions[symbol];
  const mkt = p ? p.shares * closePrice : 0;
  return Number((state.cash + mkt).toFixed(2));
}

const { feeProfile, calcCosts, applyExecutionPrice: applyExecPrice } = require("./execution_costs");

function evaluateRegimeBuyGate(day, compositeRegime, multiplier) {
  if (compositeRegime !== "high_vol_down") {
    return { allowed: true, reason: null, regime: compositeRegime, multiplier };
  }
  const hash = String(day).split("").reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  const fraction = (hash % 100) / 100;
  const allowed = fraction < multiplier;
  return {
    allowed,
    reason: allowed ? null : "high_vol_down_buy_frequency_gate",
    regime: compositeRegime,
    multiplier,
    deterministic_fraction: fraction
  };
}

function shouldAllowRegimeBuy(day, compositeRegime, multiplier) {
  return evaluateRegimeBuyGate(day, compositeRegime, multiplier).allowed;
}

function resolveCausalRegimeContext(allBars, endIndex, regimeCfg, regimeResolver = resolveCompositeRegimeFromBars) {
  const causalBars = [];
  const last = Math.min(Number(endIndex), allBars.length - 1);
  for (let i = 0; i <= last; i += 1) {
    const bar = allBars[i];
    if (Number.isFinite(bar?.close) && Number.isFinite(bar?.volume)) causalBars.push(bar);
  }
  const marketRegime = regimeResolver(causalBars);
  return {
    marketRegime,
    compositeRegime: marketRegime.regime,
    buySizeMultiplier:
      marketRegime.regime === "high_vol_down" ? regimeCfg.backtest_size_multiplier : 1,
    asOfDate: causalBars.length ? causalBars[causalBars.length - 1].date : null,
    observationCount: causalBars.length
  };
}

function tryBuy(
  state,
  symbol,
  day,
  todayBar,
  prevClose,
  dataSource,
  trades,
  strategyName,
  fp,
  regimeContext = {},
  executionContext = {}
) {
  const compositeRegime = regimeContext.compositeRegime || "unknown";
  const multiplier = Number(regimeContext.buySizeMultiplier ?? 1);
  // Callers that omit fillMatching keep the legacy next-open path; portfolio
  // backtests pass fillMatching explicitly (including bar_cross).
  const fillMatching =
    executionContext.fillMatching === undefined
      ? FILL_MATCHING.OPEN_SLIP
      : resolveFillMatching(executionContext.fillMatching);
  const fillRule = fillRuleForMatching(fillMatching);
  const decisionBase = {
    side: "BUY",
    fill_rule: fillRule,
    filled: false,
    price: null,
    shares: null,
    reference_price: null,
    regime: null,
    liquidity: null,
    risk: null,
    blocked_stage: null,
    blocked_reason: null
  };
  const regimeGate = evaluateRegimeBuyGate(day, compositeRegime, multiplier);
  decisionBase.regime = regimeGate;
  if (!regimeGate.allowed) {
    return { ...decisionBase, blocked_stage: "regime", blocked_reason: regimeGate.reason };
  }
  const liquidity = checkLiquidityForOrder("BUY", todayBar, prevClose, symbol);
  decisionBase.liquidity = liquidity;
  if (!liquidity.allowed) {
    console.warn(
      `[BACKTEST] liquidity_truncated: ${symbol} BUY blocked on ${day} (${liquidity.reason}) prev_close=${prevClose} close=${todayBar.close}`
    );
    return { ...decisionBase, blocked_stage: "liquidity", blocked_reason: liquidity.reason };
  }
  const shares = LOT();
  const referencePrice = Number(executionContext.referencePrice ?? todayBar.open);
  decisionBase.reference_price = Number.isFinite(referencePrice) ? referencePrice : null;
  const match = resolveFillPrice("BUY", todayBar, prevClose, {
    fillMatching,
    referencePrice,
    limitPrice: executionContext.limitPrice ?? prevClose,
    symbol,
    name: executionContext.name
  });
  if (!match.ok) {
    return {
      ...decisionBase,
      blocked_stage: match.blocked_stage || "match",
      blocked_reason: match.reason || "limit_not_crossed"
    };
  }
  const exec = applyExecPrice("BUY", match.raw_price, fp, todayBar);
  const price = exec.price;
  const notional = Number((shares * price).toFixed(2));
  const order = { action: "BUY", symbol, shares, price, notional };
  const risk = checkRisk(order, state, day, {
    quoteFetcher: () => ({ bar: { close: todayBar.close }, source: dataSource })
  });
  decisionBase.risk = risk;
  if (!risk.pass) {
    return { ...decisionBase, blocked_stage: "risk", blocked_reason: risk.reasons.join("; ") || "risk_rejected" };
  }
  const costs = calcCosts("BUY", notional, fp);
  const cashNeed = Number((notional + costs.total).toFixed(2));
  if (state.cash < cashNeed) {
    return { ...decisionBase, blocked_stage: "cash", blocked_reason: "insufficient_cash" };
  }

  const cur = normalizePosition(state.positions[symbol] || { shares: 0, avgPrice: 0, lastBuyDate: null });
  const newShares = cur.shares + shares;
  const totalCost = cur.avgPrice * cur.shares + notional;
  state.positions[symbol] = applyBuyToPosition(
    {
      shares: newShares,
      avgPrice: Number((totalCost / newShares).toFixed(4)),
      lastBuyDate: day,
      availableToSellShares: cur.availableToSellShares,
      sameDayLockedShares: cur.sameDayLockedShares
    },
    shares,
    day
  );
  state.cash = Number((state.cash - cashNeed).toFixed(2));
  state.tradeDates.push(`${day}T12:00:00.000Z`);
  trades.push({
    date: day,
    action: "BUY",
    symbol,
    price,
    close_price: todayBar.close,
    reference_price: referencePrice,
    signal_date: executionContext.signalDate || null,
    regime_at_signal: regimeContext.compositeRegime || "unknown",
    regime_as_of_date: regimeContext.asOfDate || executionContext.signalDate || null,
    fill_rule: fillRule,
    shares,
    notional,
    fee_total: costs.total,
    brokerage: costs.brokerage,
    stamp_duty: costs.stamp_duty,
    slippage_rate: exec.slippage_rate_applied,
    data_source: dataSource,
    strategy: strategyName
  });
  return { ...decisionBase, filled: true, price, shares };
}

function trySell(
  state,
  symbol,
  day,
  todayBar,
  prevClose,
  dataSource,
  trades,
  strategyName,
  fp,
  regimeContext = {},
  executionContext = {}
) {
  const fillMatching =
    executionContext.fillMatching === undefined
      ? FILL_MATCHING.OPEN_SLIP
      : resolveFillMatching(executionContext.fillMatching);
  const fillRule = fillRuleForMatching(fillMatching);
  const decisionBase = {
    side: "SELL",
    fill_rule: fillRule,
    filled: false,
    price: null,
    shares: null,
    reference_price: null,
    regime: null,
    liquidity: null,
    risk: null,
    blocked_stage: null,
    blocked_reason: null
  };
  const liquidity = checkLiquidityForOrder("SELL", todayBar, prevClose, symbol);
  decisionBase.liquidity = liquidity;
  if (!liquidity.allowed) {
    console.warn(
      `[BACKTEST] liquidity_truncated: ${symbol} SELL blocked on ${day} (${liquidity.reason}) prev_close=${prevClose} close=${todayBar.close}`
    );
    return { ...decisionBase, blocked_stage: "liquidity", blocked_reason: liquidity.reason };
  }
  let shares = LOT();
  const pos = normalizePosition(state.positions[symbol]);
  if (!pos || pos.shares < shares) {
    return { ...decisionBase, blocked_stage: "position", blocked_reason: "no_position_or_below_lot" };
  }
  if (shares > pos.availableToSellShares) {
    console.warn(
      `[BACKTEST] t1_lock: ${symbol} sell ${shares} capped to available=${pos.availableToSellShares} on ${day}`
    );
    shares = pos.availableToSellShares;
  }
  if (shares <= 0) {
    return { ...decisionBase, blocked_stage: "t1_lock", blocked_reason: "t1_no_shares_available_to_sell" };
  }
  const referencePrice = Number(executionContext.referencePrice ?? todayBar.open);
  decisionBase.reference_price = Number.isFinite(referencePrice) ? referencePrice : null;
  const match = resolveFillPrice("SELL", todayBar, prevClose, {
    fillMatching,
    referencePrice,
    limitPrice: executionContext.limitPrice ?? prevClose,
    symbol,
    name: executionContext.name
  });
  if (!match.ok) {
    return {
      ...decisionBase,
      blocked_stage: match.blocked_stage || "match",
      blocked_reason: match.reason || "limit_not_crossed"
    };
  }
  const exec = applyExecPrice("SELL", match.raw_price, fp, todayBar);
  const price = exec.price;
  const notional = Number((shares * price).toFixed(2));
  const order = { action: "SELL", symbol, shares, price, notional };
  const risk = checkRisk(order, state, day, {
    quoteFetcher: () => ({ bar: { close: todayBar.close }, source: dataSource })
  });
  decisionBase.risk = risk;
  if (!risk.pass) {
    const t1Blocked = risk.reasons.some((r) => String(r).includes("T+1"));
    return {
      ...decisionBase,
      blocked_stage: t1Blocked ? "t1_lock" : "risk",
      blocked_reason: risk.reasons.join("; ") || "risk_rejected"
    };
  }
  const costs = calcCosts("SELL", notional, fp);

  const next = applySellToPosition(pos, shares);
  if (!next) delete state.positions[symbol];
  else state.positions[symbol] = next;
  state.cash = Number((state.cash + notional - costs.total).toFixed(2));
  state.tradeDates.push(`${day}T12:00:00.000Z`);
  trades.push({
    date: day,
    action: "SELL",
    symbol,
    price,
    close_price: todayBar.close,
    reference_price: referencePrice,
    signal_date: executionContext.signalDate || null,
    regime_at_signal: regimeContext.compositeRegime || "unknown",
    regime_as_of_date: regimeContext.asOfDate || executionContext.signalDate || null,
    fill_rule: fillRule,
    shares,
    notional,
    fee_total: costs.total,
    brokerage: costs.brokerage,
    stamp_duty: costs.stamp_duty,
    slippage_rate: exec.slippage_rate_applied,
    data_source: dataSource,
    strategy: strategyName
  });
  return { ...decisionBase, filled: true, price, shares };
}

function buildTradeRegimeSummary(trades = []) {
  const openLots = [];
  const buckets = new Map();
  const ensureBucket = (regime) => {
    const key = regime || "unknown";
    if (!buckets.has(key)) {
      buckets.set(key, {
        regime: key,
        entry_count: 0,
        exit_count: 0,
        closed_round_trips: 0,
        realized_pnl_cny: 0,
        winning_round_trips: 0
      });
    }
    return buckets.get(key);
  };

  for (const trade of trades) {
    const shares = Number(trade?.shares || 0);
    const price = Number(trade?.price || 0);
    if (!(shares > 0) || !(price > 0)) continue;
    if (trade.action === "BUY") {
      const regime = trade.regime_at_signal || "unknown";
      ensureBucket(regime).entry_count += 1;
      openLots.push({
        shares,
        price,
        fee: Number(trade.fee_total || 0),
        regime
      });
      continue;
    }
    if (trade.action !== "SELL") continue;
    let remaining = shares;
    const sellFeePerShare = Number(trade.fee_total || 0) / shares;
    while (remaining > 0 && openLots.length) {
      const lot = openLots[0];
      const matched = Math.min(remaining, lot.shares);
      const bucket = ensureBucket(lot.regime);
      const buyFee = lot.fee * (matched / lot.shares);
      const sellFee = sellFeePerShare * matched;
      const pnl = (price - lot.price) * matched - buyFee - sellFee;
      bucket.exit_count += 1;
      bucket.closed_round_trips += 1;
      bucket.realized_pnl_cny += pnl;
      if (pnl > 0) bucket.winning_round_trips += 1;
      lot.shares -= matched;
      lot.fee -= buyFee;
      remaining -= matched;
      if (lot.shares <= 0) openLots.shift();
    }
  }

  return {
    schema: "backtest.trade_regime_summary.v1",
    attribution_basis: "entry_signal_regime_fifo",
    buckets: [...buckets.values()]
      .map((bucket) => ({
        ...bucket,
        realized_pnl_cny: Number(bucket.realized_pnl_cny.toFixed(2)),
        win_rate_pct: bucket.closed_round_trips
          ? Number(((bucket.winning_round_trips / bucket.closed_round_trips) * 100).toFixed(2))
          : null
      }))
      .sort((a, b) => a.regime.localeCompare(b.regime)),
    open_lot_count: openLots.length
  };
}

function maxDrawdownPct(equitySeries) {
  if (!equitySeries.length) return 0;
  let peak = equitySeries[0];
  let maxDd = 0;
  for (const eq of equitySeries) {
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return Number((maxDd * 100).toFixed(4));
}

function annualizedReturnPct(equitySeries) {
  if (!equitySeries || equitySeries.length < 2) return 0;
  const start = equitySeries[0];
  const end = equitySeries[equitySeries.length - 1];
  if (!(start > 0) || !(end > 0)) return 0;
  const days = Math.max(1, equitySeries.length);
  const ann = Math.pow(end / start, 252 / days) - 1;
  return Number((ann * 100).toFixed(4));
}

function dailyReturns(equitySeries) {
  const out = [];
  for (let i = 1; i < equitySeries.length; i += 1) {
    const prev = equitySeries[i - 1];
    if (prev <= 0) continue;
    out.push((equitySeries[i] - prev) / prev);
  }
  return out;
}

function sharpeRatio(equitySeries) {
  const rs = dailyReturns(equitySeries);
  if (!rs.length) return 0;
  const m = rs.reduce((a, b) => a + b, 0) / rs.length;
  const v = rs.reduce((acc, x) => acc + (x - m) ** 2, 0) / rs.length;
  const s = Math.sqrt(v);
  if (s <= 0) return 0;
  return Number(((m / s) * Math.sqrt(252)).toFixed(4));
}

function buildWalkForwardSummary(curve, options = {}) {
  const cfg = config.walkforward || {};
  const enabled = cfg.enabled !== false;
  const trainDays = Number(options.train_days || cfg.train_days || 120);
  const testDays = Number(options.test_days || cfg.test_days || 30);
  const stepDays = Number(options.step_days || cfg.step_days || 30);
  if (!enabled) return { enabled: false, reason: "disabled" };
  if (!curve || curve.length < trainDays + testDays) {
    return { enabled: true, reason: "insufficient_curve_points", segments: [] };
  }
  const segments = [];
  for (let start = trainDays; start + testDays <= curve.length; start += stepDays) {
    const trainSlice = curve.slice(start - trainDays, start).map((p) => p.equity);
    const testSlice = curve.slice(start, start + testDays).map((p) => p.equity);
    const trainRet = trainSlice.length >= 2 ? ((trainSlice[trainSlice.length - 1] - trainSlice[0]) / trainSlice[0]) * 100 : 0;
    const testRet = testSlice.length >= 2 ? ((testSlice[testSlice.length - 1] - testSlice[0]) / testSlice[0]) * 100 : 0;
    segments.push({
      train_start: curve[start - trainDays].date,
      train_end: curve[start - 1].date,
      test_start: curve[start].date,
      test_end: curve[start + testDays - 1].date,
      train_return_pct: Number(trainRet.toFixed(4)),
      test_return_pct: Number(testRet.toFixed(4)),
      test_max_drawdown_pct: maxDrawdownPct(testSlice)
    });
  }
  const avgTest = segments.length ? segments.reduce((a, b) => a + b.test_return_pct, 0) / segments.length : 0;
  const positive = segments.filter((s) => s.test_return_pct > 0).length;
  return {
    enabled: true,
    train_days: trainDays,
    test_days: testDays,
    step_days: stepDays,
    segments,
    summary: {
      segment_count: segments.length,
      avg_test_return_pct: Number(avgTest.toFixed(4)),
      positive_segment_ratio: segments.length ? Number((positive / segments.length).toFixed(4)) : 0
    }
  };
}

function buildBuyAndHoldEquity(allBars, tradingDays, initialCash) {
  const byDate = new Map(allBars.map((b) => [b.date, b.close]));
  const firstClose = byDate.get(tradingDays[0]);
  if (!firstClose || firstClose <= 0) return [];
  const shares = Math.floor(initialCash / firstClose / LOT()) * LOT();
  const spent = shares * firstClose;
  const cashRem = initialCash - spent;
  return tradingDays.map((day) => {
    const c = byDate.get(day) || firstClose;
    return Number((cashRem + shares * c).toFixed(2));
  });
}

function buildBacktestResult(
  symbol,
  start,
  end,
  dataSource,
  initialCash,
  state,
  equitySeries,
  trades,
  strategyName,
  benchmarkEquitySeries = null,
  tradingDays = null
) {
  const finalEquity = equitySeries.length ? equitySeries[equitySeries.length - 1] : initialCash;
  const totalReturnCny = Number((finalEquity - initialCash).toFixed(2));
  const totalReturnPct =
    initialCash > 0 ? Number((((finalEquity - initialCash) / initialCash) * 100).toFixed(4)) : 0;
  const maxDdPct = maxDrawdownPct(equitySeries);
  const rtTrades = trades.map((t) => ({
    timestamp: `${t.date}T12:00:00.000Z`,
    symbol: t.symbol,
    action: t.action,
    price: t.price,
    shares: t.shares,
    notional: t.notional
  }));
  const rt = calcRoundTripStats(rtTrades);
  const totalFees = Number(trades.reduce((a, t) => a + (t.fee_total || 0), 0).toFixed(4));
  const extended = buildExtendedMetrics(equitySeries, trades, benchmarkEquitySeries, { tradingDays });

  return {
    simulation_only: true,
    note: "BACKTEST ONLY / PAPER TRADE ONLY — not investment advice or future return claim.",
    strategy: strategyName,
    symbol,
    start_date: start,
    end_date: end,
    data_source: dataSource,
    initial_cash: initialCash,
    final_equity: finalEquity,
    total_return_cny: totalReturnCny,
    total_return_pct: totalReturnPct,
    annualized_return_pct: extended.annualized_return_pct,
    sharpe_ratio: extended.sharpe_ratio,
    sortino_ratio: extended.sortino_ratio,
    profit_factor: extended.profit_factor,
    calmar_ratio: extended.calmar_ratio,
    avg_win_cny: extended.avg_win_cny,
    avg_loss_cny: extended.avg_loss_cny,
    max_win_streak: extended.max_win_streak,
    max_loss_streak: extended.max_loss_streak,
    alpha: extended.alpha ?? null,
    beta: extended.beta ?? null,
    benchmark_note: extended.benchmark_note ?? null,
    max_drawdown_pct: maxDdPct,
    win_rate_pct: rt.success_rate,
    trade_count: trades.length,
    closed_round_trips: rt.closed_round_trips,
    winning_round_trips: rt.winning_round_trips,
    total_fees_cny: totalFees,
    trade_regime_summary: buildTradeRegimeSummary(trades),
    trades_preview: trades.slice(-10)
  };
}

function saveEquityCurve(payload) {
  writeJsonAtomic(EQUITY_CURVE_PATH, payload);
}

function buildEquityCurvePreview(curve, benchmarkEquitySeries, maxPoints = 320) {
  if (!Array.isArray(curve) || !curve.length) return [];
  const cap = Math.max(2, Number(maxPoints) || 320);
  const indexes = [];
  if (curve.length <= cap) {
    for (let idx = 0; idx < curve.length; idx += 1) indexes.push(idx);
  } else {
    const step = (curve.length - 1) / (cap - 1);
    for (let slot = 0; slot < cap; slot += 1) {
      indexes.push(Math.min(curve.length - 1, Math.round(slot * step)));
    }
  }
  let peak = null;
  const drawdowns = curve.map((point) => {
    const equity = Number(point?.equity);
    if (!Number.isFinite(equity)) return null;
    peak = peak == null ? equity : Math.max(peak, equity);
    return peak > 0 ? Number((((equity - peak) / peak) * 100).toFixed(4)) : null;
  });
  return [...new Set(indexes)].map((idx) => {
    const point = curve[idx] || {};
    const benchmark = Array.isArray(benchmarkEquitySeries) ? benchmarkEquitySeries[idx] : null;
    return {
      date: point.date,
      equity: Number.isFinite(Number(point.equity)) ? Number(point.equity) : null,
      benchmark_equity: Number.isFinite(Number(benchmark)) ? Number(benchmark) : null,
      drawdown_pct: drawdowns[idx],
      close: Number.isFinite(Number(point.close)) ? Number(point.close) : null,
      position_shares: Number(point.position_shares || 0)
    };
  });
}

function runBacktestSimulation(
  symbol,
  start,
  end,
  dataSource,
  allBars,
  tradingDays,
  strategyName,
  options = {}
) {
  const initialCash = config.initial_cash;
  const state = { cash: initialCash, positions: {}, tradeDates: [] };
  const trades = [];
  const equitySeries = [];
  const curve = [];
  const fp = feeProfile();
  const strategyState = {};
  const benchmarkEquitySeries = buildBuyAndHoldEquity(allBars, tradingDays, initialCash);
  const regimeCfg = resolveRegimeGateConfig();
  const regimeResolver = options.regimeResolver || resolveCompositeRegimeFromBars;
  const indicatorCache = options.indicatorCache || buildIndicatorCache(allBars);
  const dateIndex = options.dateIndex || buildDateIndex(allBars);
  const signalResolver = options.signalResolver || getStrategySignal;
  const trace = createDecisionTraceRecorder({
    enabled: options.decisionTrace !== false,
    routeDecision: options.strategyRouteDecision || null
  });

  let lastTradingDay = null;
  let pendingSignal = null;

  for (const day of tradingDays) {
    if (lastTradingDay && day !== lastTradingDay) {
      unlockPositionsForNewDay(state);
    }
    lastTradingDay = day;

    const barIdx = dateIndex.get(day);
    if (barIdx == null || barIdx < 0) continue;
    trace.beginDay(day, strategyName);
    const todayBar = allBars[barIdx];
    const prevBar = barIdx > 0 ? allBars[barIdx - 1] : todayBar;
    const prevClose = prevBar ? prevBar.close : todayBar.close;

    // Signals are confirmed only after T closes. Execute them on T+1 open so
    // the backtest never fills with a price that was unknowable at signal time.
    if (pendingSignal) {
      const executionContext = { referencePrice: todayBar.open, signalDate: pendingSignal.signalDate };
      if (pendingSignal.action === "BUY") {
        const decision = tryBuy(
          state,
          symbol,
          day,
          todayBar,
          prevClose,
          dataSource,
          trades,
          strategyName,
          fp,
          pendingSignal.regimeContext,
          executionContext
        );
        trace.recordExecution(decision, pendingSignal);
        if (strategyName === "breakout" && decision.filled) {
          strategyState.breakout_entry = decision.price;
        }
      } else if (pendingSignal.action === "SELL") {
        const decision = trySell(
          state,
          symbol,
          day,
          todayBar,
          prevClose,
          dataSource,
          trades,
          strategyName,
          fp,
          pendingSignal.regimeContext,
          executionContext
        );
        trace.recordExecution(decision, pendingSignal);
        if (strategyName === "breakout" && decision.filled) {
          strategyState.breakout_entry = null;
        }
      }
      pendingSignal = null;
    }

    if (barIdx >= 29) {
      const heldPosition = state.positions[symbol];
      strategyState.position_shares = Number(heldPosition?.shares || 0);
      strategyState.avg_entry_price = heldPosition?.avgPrice ?? null;
      const signal = signalResolver(strategyName, allBars, dataSource, strategyState, {
        indicatorCache,
        endIndex: barIdx,
        strategyParameters: options.strategyParameters || {}
      });
      trace.recordSignal(signal, strategyName);
      if (signal.action === "BUY" || signal.action === "SELL") {
        pendingSignal = {
          action: signal.action,
          signalDate: day,
          regimeContext: resolveCausalRegimeContext(allBars, barIdx, regimeCfg, regimeResolver)
        };
        trace.recordPendingSignalCreated(pendingSignal);
      }
    } else {
      trace.recordSignalSkipped("warmup_below_minimum_bars(29)");
    }
    trace.finishDay();
    const equity = markToMarket(state, symbol, todayBar.close);
    equitySeries.push(equity);
    curve.push({
      date: day,
      equity,
      cash: state.cash,
      position_shares: state.positions[symbol]?.shares || 0,
      close: todayBar.close
    });
  }

  const result = buildBacktestResult(
    symbol,
    start,
    end,
    dataSource,
    initialCash,
    state,
    equitySeries,
    trades,
    strategyName,
    benchmarkEquitySeries,
    tradingDays
  );
  result.equity_curve_preview = buildEquityCurvePreview(curve, benchmarkEquitySeries);
  result.equity_curve_preview_schema = "equity_curve_preview.v1";
  result.walk_forward = buildWalkForwardSummary(curve);
  result.execution = {
    signal_timing: "bar_close",
    fill_rule: "next_bar_open",
    pending_signal_at_end: pendingSignal
  };
  const lastSimulatedIndex = tradingDays.length ? dateIndex.get(tradingDays[tradingDays.length - 1]) : null;
  const finalRegimeContext = resolveCausalRegimeContext(
    allBars,
    lastSimulatedIndex == null ? -1 : lastSimulatedIndex,
    regimeCfg,
    regimeResolver
  );
  result.regime = {
    ...finalRegimeContext.marketRegime,
    calculation_mode: "causal_prefix",
    execution_regime_timing: "signal_bar_close",
    observations: finalRegimeContext.observationCount,
    backtest_buy_size_multiplier: finalRegimeContext.buySizeMultiplier,
    regime_hints:
      finalRegimeContext.marketRegime.regime === "high_vol_down"
        ? ["high_vol_down: BUY frequency is reduced using the regime known at each signal close"]
        : ["regime is calculated causally from data available through each signal close"]
  };
  result.indicator_cache_built = options.indicatorCache ? false : true;
  result.parameter_provenance = {
    ...(options.parameterProvenance || {}),
    effective_parameters: options.strategyParameters || {},
    parameter_hash: options.parameterProvenance?.parameter_hash || parameterHash(options.strategyParameters || {})
  };
  if (trace.enabled) {
    result.signal_funnel = buildSignalFunnel(trace.days, {
      completed_round_trips: result.closed_round_trips,
      pending_signal_at_end: pendingSignal
        ? { action: pendingSignal.action, signal_date: pendingSignal.signalDate }
        : null
    });
    result.decision_trace_schema = DECISION_TRACE_SCHEMA;
    result.decision_trace_preview = buildDecisionTracePreview(trace.days);
  }
  return { result, curve, indicatorCache, decisionTraceDays: trace.enabled ? trace.days : null };
}

function runBacktest(symbol, startDate, endDate, strategyName = "ema_macd_vol", options = {}) {
  const start = parseYmd(startDate);
  const end = parseYmd(endDate);
  if (start > end) throw new Error("start_date must be <= end_date");

  const resolvedParameters = options.strategyParameters
    ? {
        parameters: options.strategyParameters,
        provenance: {
          resolution: "explicit_runtime_override",
          parameter_set_id: options.parameterSetId || null,
          parameter_set_status: "experimental_override",
          parameter_hash: parameterHash(options.strategyParameters)
        }
      }
    : resolveParameterSet({
        strategy: strategyName,
        symbol,
        market: "CN_A",
        parameterSetId: options.parameterSetId,
        allowExperimental: options.allowExperimental
      });
  const effectiveOptions = {
    ...options,
    strategyParameters: resolvedParameters.parameters,
    parameterProvenance: resolvedParameters.provenance
  };

  let dataSource;
  let allBars;
  let priceSemantics = null;
  let barsSource = "refetch";
  if (options.barsSession?.bars?.length) {
    const { sliceBarsForBacktest } = require("./research/bars_session");
    const sliced = sliceBarsForBacktest(options.barsSession, start, end);
    dataSource = sliced.source;
    allBars = sliced.bars;
    barsSource = sliced.bars_source || "bars_session";
    priceSemantics = sliced.price_semantics || options.barsSession.price_semantics || null;
    if (sliced.warnings?.length) options._bars_session_warnings = sliced.warnings;
  } else if (options.preloaded?.bars?.length) {
    dataSource = options.preloaded.source || "preloaded";
    allBars = options.preloaded.bars;
    barsSource = options.preloaded.bars_source || "preloaded";
    priceSemantics = options.preloaded.price_semantics || null;
  } else {
    const resolved = resolveSymbolBarsForRange(symbol, start, end, { useCase: "backtest", priceSemantics: options.priceSemantics });
    dataSource = resolved.source;
    allBars = resolved.bars;
    priceSemantics = resolved.price_semantics || null;
  }
  if (!allBars.length) throw new Error("No bars in range; widen dates or check data source.");
  const tradingDays = listTradingDaysInRange(allBars, start, end);
  if (!tradingDays.length) throw new Error("No trading days in [start_date, end_date] overlap with loaded bars.");

  const { result, curve, decisionTraceDays } = runBacktestSimulation(
    symbol,
    start,
    end,
    dataSource,
    allBars,
    tradingDays,
    strategyName,
    effectiveOptions
  );
  if (decisionTraceDays && options.saveDecisionTrace !== false) {
    const tracePath = runtimePath(
      "backtest",
      `decision_trace_${symbol.replace(/\./g, "_")}_${strategyName}_${start}_${end}.json`
    );
    try {
      writeJsonAtomic(tracePath, {
        schema_version: DECISION_TRACE_SCHEMA,
        banner: "BACKTEST ONLY / PAPER TRADE ONLY",
        generated_at: new Date().toISOString(),
        symbol,
        strategy: strategyName,
        start_date: start,
        end_date: end,
        signal_funnel: result.signal_funnel || null,
        days: decisionTraceDays
      });
      result.decision_trace_file = tracePath;
    } catch (e) {
      result.decision_trace_file = null;
      result.decision_trace_write_error = e.message || String(e);
    }
  }
  result.bars_source = barsSource;
  result.parameters = resolvedParameters.parameters;
  result.parameter_set = resolvedParameters.provenance;
  result.price_semantics = priceSemantics;
  if (options._bars_session_warnings?.length) {
    result.bars_session_warnings = options._bars_session_warnings;
  }
  if (options.saveEquityCurve !== false) {
    saveEquityCurve({
      banner: "BACKTEST ONLY / PAPER TRADE ONLY",
      generated_at: new Date().toISOString(),
      strategy: strategyName,
      symbol,
      start_date: start,
      end_date: end,
      data_source: dataSource,
      points: curve
    });
  }
  return result;
}

function compareStrategies(symbol, startDate, endDate, strategyNames = getStrategyNames()) {
  return compareStrategiesFast(symbol, startDate, endDate, strategyNames);
}

function compareStrategiesFast(symbol, startDate, endDate, strategyNames = getStrategyNames()) {
  const start = parseYmd(startDate);
  const end = parseYmd(endDate);
  const resolved = resolveSymbolBarsForRange(symbol, start, end, { useCase: "backtest" });
  const allBars = resolved.bars || [];
  if (!allBars.length) throw new Error("No bars in range; widen dates or check data source.");
  const tradingDays = listTradingDaysInRange(allBars, start, end);
  const indicatorCache = buildIndicatorCache(allBars);
  const dateIndex = buildDateIndex(allBars);
  const preloaded = { bars: allBars, source: resolved.source, bars_source: "shared_compare_load", price_semantics: resolved.price_semantics };
  const sharedOpts = {
    preloaded,
    indicatorCache,
    dateIndex,
    saveEquityCurve: false,
    saveDecisionTrace: false
  };
  const metrics = strategyNames.map((name) =>
    runBacktest(symbol, startDate, endDate, name, sharedOpts)
  );
  const winner = metrics
    .slice()
    .sort((a, b) => (b.total_return_pct - a.total_return_pct) || (a.max_drawdown_pct - b.max_drawdown_pct))[0];
  return {
    simulation_only: true,
    banner: "BACKTEST ONLY / PAPER TRADE ONLY",
    symbol,
    start_date: start,
    end_date: end,
    strategy_count: metrics.length,
    bars_loaded_once: true,
    indicator_cache_built: true,
    data_source: resolved.source,
    price_semantics: resolved.price_semantics,
    winner_strategy: winner?.strategy || null,
    metrics,
    baseline_vs_new: metrics
      .map((m) => ({
        strategy: m.strategy,
        total_return_pct: m.total_return_pct,
        annualized_return_pct: m.annualized_return_pct,
        sharpe_ratio: m.sharpe_ratio,
        sortino_ratio: m.sortino_ratio,
        profit_factor: m.profit_factor,
        calmar_ratio: m.calmar_ratio,
        max_drawdown_pct: m.max_drawdown_pct,
        win_rate_pct: m.win_rate_pct,
        alpha: m.alpha,
        beta: m.beta,
        max_win_streak: m.max_win_streak,
        max_loss_streak: m.max_loss_streak,
        walk_forward_stability: m.walk_forward?.summary?.positive_segment_ratio ?? null
      }))
      .sort((a, b) => (b.total_return_pct - a.total_return_pct))
  };
}

function compareBasket(symbols, startDate, endDate, strategyNames = getStrategyNames()) {
  const clean = symbols.map((s) => s.trim()).filter(Boolean);
  if (!clean.length) throw new Error("compare-basket requires at least one symbol.");
  const perStrategy = strategyNames.map((strategy) => {
    const runs = clean.map((symbol) => runBacktest(symbol, startDate, endDate, strategy));
    const avgReturn = Number((runs.reduce((a, r) => a + r.total_return_pct, 0) / runs.length).toFixed(4));
    const avgMaxDd = Number((runs.reduce((a, r) => a + r.max_drawdown_pct, 0) / runs.length).toFixed(4));
    const totalTrades = runs.reduce((a, r) => a + r.trade_count, 0);
    return {
      strategy,
      basket_avg_return_pct: avgReturn,
      basket_avg_max_drawdown_pct: avgMaxDd,
      basket_total_trades: totalTrades,
      by_symbol: runs
    };
  });
  const winner = perStrategy.slice().sort((a, b) => b.basket_avg_return_pct - a.basket_avg_return_pct)[0];
  return {
    simulation_only: true,
    banner: "BACKTEST ONLY / PAPER TRADE ONLY",
    symbols: clean,
    start_date: parseYmd(startDate),
    end_date: parseYmd(endDate),
    strategy_count: strategyNames.length,
    winner_strategy: winner?.strategy || null,
    strategies: perStrategy,
    baseline_vs_new: perStrategy
      .map((s) => ({
        strategy: s.strategy,
        basket_avg_return_pct: s.basket_avg_return_pct,
        basket_avg_max_drawdown_pct: s.basket_avg_max_drawdown_pct,
        basket_total_trades: s.basket_total_trades
      }))
      .sort((a, b) => b.basket_avg_return_pct - a.basket_avg_return_pct)
  };
}

module.exports = {
  runBacktest,
  runBacktestSimulation,
  compareStrategies,
  compareStrategiesFast,
  compareBasket,
  getStrategyNames,
  EQUITY_CURVE_PATH,
  resolveCausalRegimeContext,
  evaluateRegimeBuyGate,
  // Shared with portfolio_backtest so multi-symbol fills stay on the same engine.
  tryBuy,
  trySell,
  // Exposed for decision-contract unit tests only; not a public API.
  _internals: { tryBuy, trySell }
};
