/**
 * Multi-symbol backtest with one shared cash account.
 * Reuses tryBuy/trySell so fill matching, T+1, costs, and risk stay on the same engine.
 */
const config = require("./config.json");
const { resolveSymbolBarsForRange } = require("./data_provider");
const { buildIndicatorCache, buildDateIndex } = require("./indicator_cache");
const { getStrategySignal } = require("./strategies");
const { resolveCompositeRegimeFromBars, resolveRegimeGateConfig } = require("./research/regime_gate");
const {
  tryBuy,
  trySell,
  resolveCausalRegimeContext
} = require("./backtest");
const { createOrder } = require("./order_model");
const { computeDailyPnl, summarizeDailyPnl } = require("./daily_pnl");
const { unlockPositionsForNewDay } = require("./a_share_limits");
const { feeProfile } = require("./execution_costs");
const { fillRuleForMatching, resolveFillMatching } = require("./fill_matching");
const { resolveSizingMode, resolveSellShares, SIZING_MODE } = require("./position_sizing");
const { executionRegime, fillTtlSessions } = require("./execution_regime");

const LOT = () => config.min_lot_size;

function bump(counter, key) {
  if (!key) return;
  counter[key] = (counter[key] || 0) + 1;
}

/**
 * max_open_positions is only reachable if the per-symbol and total exposure
 * caps leave room for that many names. Say so instead of letting the run look
 * under-diversified for no visible reason.
 */
function describeCapacity(maxOpen, sizingMode) {
  const perSymbol = Number(config.max_position_pct_per_symbol);
  const total = Number(config.max_total_position_pct);
  const fullSizeNames = perSymbol > 0 ? Math.floor(total / perSymbol) : null;
  const reachable = sizingMode === SIZING_MODE.RISK_BUDGET || fullSizeNames == null || fullSizeNames >= maxOpen;
  return {
    max_open_positions: maxOpen,
    max_position_pct_per_symbol: perSymbol,
    max_total_position_pct: total,
    max_single_trade_notional: Number(config.max_single_trade_notional),
    implied_full_size_names: fullSizeNames,
    max_open_positions_reachable: reachable,
    note: reachable
      ? null
      : `Risk caps allow about ${fullSizeNames} full-size names, so max_open_positions=${maxOpen} cannot be reached; lower max_position_pct_per_symbol or use position_sizing.mode=risk_budget.`
  };
}

function parseYmd(s) {
  const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error("Dates must be YYYY-MM-DD");
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function round2(n) {
  return Number(Number(n).toFixed(2));
}

function openPositionCount(state) {
  return Object.values(state.positions || {}).filter((p) => (Number(p?.shares) || 0) > 0).length;
}

function unionTradingDays(barsBySymbol, start, end) {
  const set = new Set();
  for (const bars of Object.values(barsBySymbol)) {
    for (const bar of bars || []) {
      const d = String(bar?.date || "").slice(0, 10);
      if (d >= start && d <= end) set.add(d);
    }
  }
  return Array.from(set).sort();
}

function markToMarketPortfolio(state, lastCloseBySymbol) {
  let mkt = 0;
  for (const [sym, pos] of Object.entries(state.positions || {})) {
    const shares = Number(pos?.shares) || 0;
    const px = Number(lastCloseBySymbol[sym]);
    if (shares > 0 && Number.isFinite(px)) mkt += shares * px;
  }
  return round2(Number(state.cash) + mkt);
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

function loadBarsBySymbol(symbols, start, end, options = {}) {
  const barsBySymbol = {};
  const sources = {};
  if (options.barsBySymbol) {
    for (const symbol of symbols) {
      barsBySymbol[symbol] = options.barsBySymbol[symbol] || [];
      sources[symbol] = options.sources?.[symbol] || "preloaded";
    }
    return { barsBySymbol, sources };
  }
  for (const symbol of symbols) {
    const resolved = resolveSymbolBarsForRange(symbol, start, end, {
      useCase: "backtest",
      priceSemantics: options.priceSemantics
    });
    barsBySymbol[symbol] = resolved.bars || [];
    sources[symbol] = resolved.source || "unknown";
  }
  return { barsBySymbol, sources };
}

function runPortfolioBacktest(symbols, startDate, endDate, strategyName = "ema_macd_vol", options = {}) {
  const start = parseYmd(startDate);
  const end = parseYmd(endDate);
  const clean = (Array.isArray(symbols) ? symbols : String(symbols || "").split(","))
    .map((s) => String(s || "").trim().toUpperCase())
    .filter(Boolean)
    .sort();
  if (clean.length < 2) throw new Error("portfolio backtest requires at least two symbols");
  if (start > end) throw new Error("start_date must be <= end_date");

  const { barsBySymbol, sources } = loadBarsBySymbol(clean, start, end, options);
  const tradingDays = unionTradingDays(barsBySymbol, start, end);
  if (!tradingDays.length) throw new Error("No overlapping trading days in range");

  const maxOpen = Number(
    options.maxOpenPositions ?? config.portfolio_backtest?.max_open_positions ?? 8
  );
  const fillMatching = resolveFillMatching(options.fillMatching);
  const fillRule = fillRuleForMatching(fillMatching);
  const sizingMode = resolveSizingMode(options.sizingMode);
  const initialCash = Number(options.initialCash ?? config.initial_cash);
  const fp = feeProfile();
  const regimeCfg = resolveRegimeGateConfig();
  const regimeResolver = options.regimeResolver || resolveCompositeRegimeFromBars;
  const signalResolver = options.signalResolver || getStrategySignal;

  const caches = {};
  const dateIndexes = {};
  const lastCloseBySymbol = {};
  for (const symbol of clean) {
    caches[symbol] = options.indicatorCaches?.[symbol] || buildIndicatorCache(barsBySymbol[symbol] || []);
    dateIndexes[symbol] = options.dateIndexes?.[symbol] || buildDateIndex(barsBySymbol[symbol] || []);
  }

  const state = { cash: initialCash, positions: {}, tradeDates: [] };
  const trades = [];
  const orders = [];
  const dailyPnl = [];
  const equitySeries = [];
  const curve = [];
  const pendingBySymbol = {};
  const strategyStateBySymbol = {};
  const skippedMaxPositions = [];
  const droppedOrders = [];
  const blockedByStage = {};
  const blockedReasons = {};
  const ttl = fillTtlSessions(options.fillTtlSessions);

  let lastTradingDay = null;
  for (const day of tradingDays) {
    if (lastTradingDay && day !== lastTradingDay) unlockPositionsForNewDay(state);
    lastTradingDay = day;

    const startSharesBySymbol = {};
    for (const symbol of clean) {
      startSharesBySymbol[symbol] = Number(state.positions[symbol]?.shares) || 0;
      const bars = barsBySymbol[symbol] || [];
      const barIdx = dateIndexes[symbol].get(day);
      if (barIdx != null && Number.isFinite(Number(bars[barIdx]?.close))) {
        lastCloseBySymbol[symbol] = Number(bars[barIdx].close);
      }
    }
    const dayFills = [];

    const pendingSymbols = Object.keys(pendingBySymbol).sort();
    // Sells first to free cash; competing buys then go by signal strength, so a
    // scarce cash account funds its best names rather than its alphabetical ones.
    const byRankThenSymbol = (a, b) =>
      (pendingBySymbol[b].rank ?? 0) - (pendingBySymbol[a].rank ?? 0) || a.localeCompare(b);
    const sellFirst = [
      ...pendingSymbols.filter((s) => pendingBySymbol[s].action === "SELL"),
      ...pendingSymbols.filter((s) => pendingBySymbol[s].action === "BUY").sort(byRankThenSymbol)
    ];
    for (const symbol of sellFirst) {
      const pending = pendingBySymbol[symbol];
      const bars = barsBySymbol[symbol] || [];
      const barIdx = dateIndexes[symbol].get(day);
      // No session for this name: the order waits without burning an attempt.
      if (barIdx == null || pending.lastAttemptDate === day) continue;
      const todayBar = bars[barIdx];
      const prevBar = barIdx > 0 ? bars[barIdx - 1] : todayBar;
      const prevClose = prevBar ? prevBar.close : todayBar.close;

      // Sells above may have freed a slot, so the portfolio gate is re-checked here too.
      const opensNewName =
        pending.action === "BUY" && !((Number(state.positions[symbol]?.shares) || 0) > 0);
      if (opensNewName && openPositionCount(state) >= maxOpen) {
        skippedMaxPositions.push({ date: day, symbol, reason: "max_open_positions_at_fill" });
        delete pendingBySymbol[symbol];
        continue;
      }

      const executionContext = {
        referencePrice: todayBar.open,
        limitPrice: pending.limitPrice != null ? pending.limitPrice : prevClose,
        signalDate: pending.signalDate,
        order: pending.order,
        orders,
        fillMatching,
        sizingMode
      };
      const decision =
        pending.action === "BUY"
          ? tryBuy(
              state,
              symbol,
              day,
              todayBar,
              prevClose,
              sources[symbol],
              trades,
              strategyName,
              fp,
              pending.regimeContext,
              executionContext
            )
          : trySell(
              state,
              symbol,
              day,
              todayBar,
              prevClose,
              sources[symbol],
              trades,
              strategyName,
              fp,
              pending.regimeContext,
              executionContext
            );
      if (decision.fill) dayFills.push(decision.fill);
      if (decision.filled) {
        delete pendingBySymbol[symbol];
        continue;
      }

      bump(blockedByStage, decision.blocked_stage || "unknown");
      bump(blockedReasons, decision.blocked_reason || decision.blocked_stage || "unknown");
      const attempts = (Number(pending.attempts) || 0) + 1;
      if (attempts < ttl) {
        pendingBySymbol[symbol] = { ...pending, attempts, lastAttemptDate: day };
      } else {
        droppedOrders.push({
          date: day,
          symbol,
          action: pending.action,
          signal_date: pending.signalDate,
          attempts,
          blocked_stage: decision.blocked_stage || null,
          reject_reason: decision.blocked_reason || null
        });
        delete pendingBySymbol[symbol];
      }
    }

    const daySignals = [];
    for (const symbol of clean) {
      const bars = barsBySymbol[symbol] || [];
      const barIdx = dateIndexes[symbol].get(day);
      if (barIdx == null || barIdx < 29) continue;
      const strategyState = strategyStateBySymbol[symbol] || (strategyStateBySymbol[symbol] = {});
      const signal = signalResolver(strategyName, bars, sources[symbol], strategyState, {
        indicatorCache: caches[symbol],
        endIndex: barIdx,
        strategyParameters: options.strategyParameters || {}
      });
      if (signal.action !== "BUY" && signal.action !== "SELL") continue;
      daySignals.push({
        symbol,
        signal,
        bars,
        barIdx,
        todayBar: bars[barIdx],
        rank: Number(signal.confidence?.score ?? signal.score ?? 0)
      });
    }

    const queueSignal = ({ symbol, signal, bars, barIdx, todayBar, rank }) => {
      pendingBySymbol[symbol] = {
        action: signal.action,
        signalDate: day,
        rank,
        // The limit is the signal-bar close and stays pinned across retries.
        limitPrice: Number.isFinite(Number(todayBar.close)) ? Number(todayBar.close) : null,
        attempts: 0,
        lastAttemptDate: null,
        regimeContext: resolveCausalRegimeContext(bars, barIdx, regimeCfg, regimeResolver),
        order: createOrder({
          action: signal.action,
          symbol,
          shares: signal.action === "SELL" ? resolveSellShares(state, symbol, sizingMode) : LOT(),
          signalDate: day
        })
      };
    };

    for (const row of daySignals.filter((r) => r.signal.action === "SELL")) queueSignal(row);
    // The last open slot goes to the strongest signal, not the first symbol alphabetically.
    const buyCandidates = daySignals
      .filter((r) => r.signal.action === "BUY")
      .sort((a, b) => b.rank - a.rank || a.symbol.localeCompare(b.symbol));
    for (const row of buyCandidates) {
      const held = (Number(state.positions[row.symbol]?.shares) || 0) > 0;
      const pendingNewBuys = Object.entries(pendingBySymbol).filter(
        ([sym, pending]) => pending.action === "BUY" && !(Number(state.positions[sym]?.shares) > 0)
      ).length;
      if (!held && openPositionCount(state) + pendingNewBuys >= maxOpen) {
        skippedMaxPositions.push({ date: day, symbol: row.symbol, reason: "max_open_positions", rank: row.rank });
        continue;
      }
      queueSignal(row);
    }

    const equity = markToMarketPortfolio(state, lastCloseBySymbol);
    equitySeries.push(equity);
    curve.push({
      date: day,
      equity,
      cash: state.cash,
      position_count: openPositionCount(state),
      position_shares: Object.fromEntries(
        Object.entries(state.positions || {}).map(([sym, pos]) => [sym, pos.shares || 0])
      )
    });

    let holding = 0;
    let trading = 0;
    let commission = 0;
    let slippage = 0;
    for (const symbol of clean) {
      const bars = barsBySymbol[symbol] || [];
      const barIdx = dateIndexes[symbol].get(day);
      const todayBar = barIdx != null ? bars[barIdx] : null;
      const prevBar = barIdx > 0 ? bars[barIdx - 1] : todayBar;
      const fills = dayFills.filter((f) => f.symbol === symbol);
      if (!todayBar && !fills.length) continue;
      const row = computeDailyPnl({
        date: day,
        startShares: startSharesBySymbol[symbol] || 0,
        close: todayBar ? todayBar.close : lastCloseBySymbol[symbol],
        preClose: prevBar ? prevBar.close : todayBar?.close,
        fills
      });
      holding += row.holding_pnl;
      trading += row.trading_pnl;
      commission += row.commission;
      slippage += row.slippage_cny;
    }
    dailyPnl.push({
      date: day,
      holding_pnl: Number(holding.toFixed(4)),
      trading_pnl: Number(trading.toFixed(4)),
      commission: Number(commission.toFixed(4)),
      slippage_cny: Number(slippage.toFixed(4)),
      net_pnl: Number((holding + trading - commission).toFixed(2))
    });
  }

  const finalEquity = equitySeries.length ? equitySeries[equitySeries.length - 1] : initialCash;
  const pendingAtEnd = Object.entries(pendingBySymbol).map(([symbol, row]) => ({
    symbol,
    action: row.action,
    signal_date: row.signalDate
  }));
  for (const row of Object.values(pendingBySymbol)) {
    if (row.order) orders.push(row.order);
  }

  return {
    simulation_only: true,
    note: "BACKTEST ONLY / PAPER TRADE ONLY — shared-capital portfolio, not a live allocator.",
    shared_capital: true,
    strategy: strategyName,
    symbols: clean,
    start_date: start,
    end_date: end,
    data_sources: sources,
    initial_cash: initialCash,
    final_equity: finalEquity,
    total_return_pct:
      initialCash > 0 ? Number((((finalEquity - initialCash) / initialCash) * 100).toFixed(4)) : 0,
    max_drawdown_pct: maxDrawdownPct(equitySeries),
    trade_count: trades.length,
    total_fees_cny: Number(trades.reduce((a, t) => a + (t.fee_total || 0), 0).toFixed(4)),
    max_open_positions: maxOpen,
    capacity: describeCapacity(maxOpen, sizingMode),
    skipped_max_positions: skippedMaxPositions.length,
    skipped_max_positions_preview: skippedMaxPositions.slice(-20),
    dropped_orders: droppedOrders.length,
    dropped_orders_preview: droppedOrders.slice(-20),
    execution: {
      ...executionRegime({ fillMatching, sizingMode, fillTtlSessions: ttl }),
      fill_order: "sells_then_buys_by_signal_rank",
      blocked_by_stage: blockedByStage,
      blocked_reasons: blockedReasons,
      pending_signal_at_end: pendingAtEnd
    },
    trades_preview: trades.slice(-20),
    orders,
    order_count: orders.length,
    daily_pnl: dailyPnl,
    daily_pnl_summary: summarizeDailyPnl(dailyPnl),
    equity_curve_preview: curve.slice(-320).map((p) => ({
      date: p.date,
      equity: p.equity,
      cash: p.cash,
      position_count: p.position_count
    })),
    positions: state.positions,
    cash: state.cash
  };
}

module.exports = {
  runPortfolioBacktest,
  unionTradingDays,
  markToMarketPortfolio,
  openPositionCount
};
