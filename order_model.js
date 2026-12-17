/**
 * Shared order / trade records for backtest and paper fills.
 * All-or-nothing lot fills: no PARTTRADED.
 */
const STATUS = {
  PENDING: "PENDING",
  FILLED: "FILLED",
  REJECTED: "REJECTED"
};

let seq = 0;

function nextId(prefix) {
  seq += 1;
  return `${prefix}_${seq}`;
}

function resetIdsForTests() {
  seq = 0;
}

function createOrder(input = {}) {
  const action = String(input.action || "").toUpperCase();
  const symbol = String(input.symbol || "").toUpperCase();
  const shares = Number(input.shares) || 0;
  return {
    orderid: input.orderid || nextId("ord"),
    action,
    symbol,
    shares,
    signal_date: input.signalDate || input.signal_date || null,
    queued_at: input.queuedAt || input.queued_at || null,
    status: input.status || STATUS.PENDING,
    reject_reason: input.reject_reason || null,
    blocked_stage: input.blocked_stage || null,
    traded: Number(input.traded) || 0,
    price: input.price != null ? input.price : null
  };
}

function markFilled(order, fill = {}) {
  const shares = Number(fill.shares != null ? fill.shares : order.shares) || 0;
  return {
    ...order,
    status: STATUS.FILLED,
    traded: shares,
    shares,
    price: fill.price != null ? fill.price : order.price,
    reject_reason: null,
    blocked_stage: null
  };
}

function markRejected(order, stage, reason) {
  return {
    ...order,
    status: STATUS.REJECTED,
    blocked_stage: stage || null,
    reject_reason: reason || null,
    traded: 0
  };
}

function createTrade(order, fill = {}, extra = {}) {
  const action = order.action || fill.action;
  const trade = {
    tradeid: extra.tradeid || nextId("trd"),
    orderid: order.orderid,
    date: fill.date || extra.date,
    action,
    symbol: order.symbol,
    price: fill.price,
    close_price: extra.close_price != null ? extra.close_price : fill.close_price ?? null,
    reference_price: fill.reference_price != null ? fill.reference_price : extra.reference_price ?? null,
    signal_date: extra.signal_date != null ? extra.signal_date : order.signal_date,
    fill_rule: extra.fill_rule || fill.fill_rule || "next_bar_open",
    shares: fill.shares,
    notional: fill.notional,
    fee_total: fill.fee_total,
    brokerage: fill.brokerage,
    stamp_duty: fill.stamp_duty,
    slippage_rate: fill.slippage_rate,
    slippage_clamped_at_limit: fill.slippage_clamped_at_limit === true,
    limit_price: fill.limit_price != null ? fill.limit_price : null,
    data_source: extra.data_source || null,
    strategy: extra.strategy || null
  };
  if (action === "BUY") {
    if (extra.regime_at_signal != null) trade.regime_at_signal = extra.regime_at_signal;
    if (extra.regime_as_of_date != null) trade.regime_as_of_date = extra.regime_as_of_date;
  }
  return trade;
}

module.exports = {
  STATUS,
  nextId,
  resetIdsForTests,
  createOrder,
  markFilled,
  markRejected,
  createTrade
};
