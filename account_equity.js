/**
 * Mark-to-market account equity for risk checks.
 */
const { getLatestBarWithSource } = require("./data_provider");

function num(v, fallback = null) {
  return Number.isFinite(v) ? v : fallback;
}

function resolvePositionMarkPrice(symbol, position = {}, options = {}) {
  const quoteFetcher = options.quoteFetcher || ((sym) => getLatestBarWithSource(sym));
  const fromPos =
    num(position.market_price, null) ??
    num(position.last_price, null) ??
    num(position.mark_price, null) ??
    num(position.last_mark_price, null);

  if (fromPos != null && fromPos > 0) {
    return { price: fromPos, source: "position_field", degraded: false };
  }

  if (options.skipLiveQuote === true) {
    const avg = num(position.avgPrice, null);
    if (avg != null && avg > 0) {
      return { price: avg, source: "avg_price_fallback", degraded: true };
    }
    return { price: null, source: "unavailable", degraded: true };
  }

  try {
    const latest = quoteFetcher(symbol);
    const close = num(latest?.bar?.close, null);
    if (close != null && close > 0) {
      return { price: close, source: latest?.source || "quote", degraded: false };
    }
  } catch (_) {
    /* fall through */
  }

  const avg = num(position.avgPrice, null);
  if (avg != null && avg > 0) {
    return { price: avg, source: "avg_price_fallback", degraded: true };
  }
  return { price: null, source: "unavailable", degraded: true };
}

function computeAccountEquity(accountState = {}, options = {}) {
  const cash = num(accountState.cash, 0);
  const positions = accountState.positions || {};
  let totalPositionValue = 0;
  const marks = {};
  const mtm_degraded_symbols = [];

  for (const [symbol, raw] of Object.entries(positions)) {
    const shares = num(raw?.shares, 0);
    if (!(shares > 0)) continue;
    const mark = resolvePositionMarkPrice(symbol, raw, options);
    marks[symbol] = mark;
    if (mark.price == null) continue;
    totalPositionValue += shares * mark.price;
    if (mark.degraded) mtm_degraded_symbols.push(symbol);
  }

  const equity = cash + totalPositionValue;
  const allDegraded =
    Object.keys(positions).length > 0 &&
    mtm_degraded_symbols.length === Object.keys(positions).filter((s) => num(positions[s]?.shares, 0) > 0).length;

  return {
    cash,
    totalPositionValue: Number(totalPositionValue.toFixed(2)),
    equity: Number(equity.toFixed(2)),
    marks,
    mtm_degraded_symbols,
    equity_basis: allDegraded ? "cost_fallback" : mtm_degraded_symbols.length ? "mark_to_market_partial" : "mark_to_market"
  };
}

module.exports = {
  resolvePositionMarkPrice,
  computeAccountEquity
};
