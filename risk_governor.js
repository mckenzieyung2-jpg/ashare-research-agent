const config = require("./config.json");

function isSameDay(a, b) {
  return a.slice(0, 10) === b.slice(0, 10);
}

function checkRisk(order, accountState, asOfDate = null) {
  const reasons = [];
  const totalPositionValue = Object.values(accountState.positions || {}).reduce(
    (acc, p) => acc + p.shares * p.avgPrice,
    0
  );
  const equity = accountState.cash + totalPositionValue;
  const lotNotional = order.price * config.min_lot_size;

  const checks = {
    simulationOnly: config.simulation_only === true,
    noMargin: config.allow_margin === false,
    noLeverage: config.allow_leverage === false,
    noShort: config.allow_short === false,
    noIntradayHighFrequency: config.allow_intraday_high_frequency === false,
    lotSize: order.shares % config.min_lot_size === 0,
    maxSingleTradeNotional: order.notional <= config.max_single_trade_notional,
    maxDailyTrades: true,
    maxPositionPerSymbol: true,
    maxTotalPositionPct: true,
    minCashReservePct: true
  };

  if (!checks.simulationOnly) reasons.push("Simulation mode must stay enabled");
  if (!checks.noMargin) reasons.push("Margin is forbidden in this MVP");
  if (!checks.noLeverage) reasons.push("Leverage is forbidden in this MVP");
  if (!checks.noShort && order.action === "SELL") reasons.push("Short selling is forbidden");
  if (!checks.noIntradayHighFrequency) reasons.push("Intraday high-frequency mode is forbidden");
  if (!checks.lotSize) reasons.push(`Shares must be multiple of ${config.min_lot_size}`);
  if (!checks.maxSingleTradeNotional) {
    reasons.push(`Order notional exceeds ${config.max_single_trade_notional}`);
  }

  const today = asOfDate || new Date().toISOString().slice(0, 10);
  const todayTrades = (accountState.tradeDates || []).filter((ts) => isSameDay(ts, today)).length;
  checks.maxDailyTrades = todayTrades < config.max_daily_trades;
  if (!checks.maxDailyTrades) reasons.push(`Daily trade limit reached (${config.max_daily_trades})`);

  if (order.action === "BUY") {
    if (lotNotional > config.max_single_trade_notional) {
      reasons.push(
        `Small-capital account unsuitable for ${order.symbol}: 100-share lot notional ${lotNotional.toFixed(2)} exceeds ${config.max_single_trade_notional}`
      );
    }

    const currentQty = accountState.positions?.[order.symbol]?.shares || 0;
    const currentPx = accountState.positions?.[order.symbol]?.avgPrice || order.price;
    const currentValue = currentQty * currentPx;
    const nextValue = currentValue + order.notional;
    const nextWeight = equity > 0 ? nextValue / equity : 1;
    checks.maxPositionPerSymbol = nextWeight <= config.max_position_pct_per_symbol;
    if (!checks.maxPositionPerSymbol) {
      reasons.push(`Symbol position would exceed ${(config.max_position_pct_per_symbol * 100).toFixed(0)}%`);
    }

    const nextTotalPositionValue = totalPositionValue + order.notional;
    const nextTotalPositionPct = equity > 0 ? nextTotalPositionValue / equity : 1;
    checks.maxTotalPositionPct = nextTotalPositionPct < config.max_total_position_pct;
    if (!checks.maxTotalPositionPct) {
      reasons.push(`Full-positioning forbidden: total position would exceed ${(config.max_total_position_pct * 100).toFixed(0)}%`);
    }

    const nextCash = accountState.cash - order.notional;
    const minCashReserve = equity * config.min_cash_reserve_pct;
    checks.minCashReservePct = nextCash >= minCashReserve;
    if (!checks.minCashReservePct) {
      reasons.push(`Cash reserve would fall below ${(config.min_cash_reserve_pct * 100).toFixed(0)}%`);
    }
  }

  if (order.action === "SELL") {
    const position = accountState.positions?.[order.symbol];
    const normalized = position
      ? {
          ...position,
          availableToSellShares:
            position.availableToSellShares != null
              ? position.availableToSellShares
              : Math.max(0, (position.shares || 0) - (position.sameDayLockedShares || 0))
        }
      : null;
    const sellable = normalized?.availableToSellShares ?? normalized?.shares ?? 0;
    if (!normalized || sellable < order.shares) {
      reasons.push(
        sellable < (normalized?.shares || 0)
          ? `T+1 rule: only ${sellable} shares available to sell today`
          : "Cannot sell more shares than existing position"
      );
    }
    const buyDate = position?.lastBuyDate;
    if (buyDate && buyDate === today) {
      reasons.push("T+1 rule: selling on same day as buy is forbidden");
    }
  }

  return {
    pass: reasons.length === 0,
    checks,
    reasons
  };
}

module.exports = {
  checkRisk
};
