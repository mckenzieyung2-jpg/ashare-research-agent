/**
 * BUY sizing and the risk ceilings that actually bind an order.
 *
 * fixed_lot keeps the caller-provided share count (historical behaviour), so a
 * name whose one lot exceeds max_single_trade_notional is still rejected.
 * risk_budget derives the share count from the binding ceiling instead, which
 * is what makes shared-capital competition meaningful on a small account.
 *
 * Either way the ceilings are reported, so a rejection says which limit bound.
 */
const config = require("./config.json");
const { computeAccountEquity } = require("./account_equity");

const SIZING_MODE = {
  FIXED_LOT: "fixed_lot",
  RISK_BUDGET: "risk_budget"
};

function round2(n) {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function resolveSizingMode(override) {
  const raw = String(
    override || (config.position_sizing || {}).mode || SIZING_MODE.FIXED_LOT
  ).toLowerCase();
  return raw === SIZING_MODE.RISK_BUDGET ? SIZING_MODE.RISK_BUDGET : SIZING_MODE.FIXED_LOT;
}

function heldValue(symbol, state, snapshot) {
  const shares = Number(state.positions?.[symbol]?.shares) || 0;
  if (!(shares > 0)) return 0;
  const mark = Number(snapshot.marks?.[symbol]?.price);
  return Number.isFinite(mark) ? shares * mark : 0;
}

/** CNY headroom per constraint for one BUY, and which constraint binds. */
function resolveBuyBudget(state, symbol, options = {}) {
  const snapshot = options.equitySnapshot || computeAccountEquity(state, options);
  const equity = Number(snapshot.equity) || 0;
  const limits = {
    single_trade_notional: Number(config.max_single_trade_notional),
    symbol_position:
      config.max_position_pct_per_symbol * equity - heldValue(symbol, state, snapshot),
    total_position:
      config.max_total_position_pct * equity - Number(snapshot.totalPositionValue || 0),
    cash_after_reserve: Number(state.cash || 0) - config.min_cash_reserve_pct * equity
  };

  let binding = null;
  let budget = Infinity;
  const reported = {};
  for (const [key, value] of Object.entries(limits)) {
    reported[key] = round2(value);
    if (!Number.isFinite(value)) continue;
    if (value < budget) {
      budget = value;
      binding = key;
    }
  }

  return {
    equity: round2(equity),
    limits: reported,
    budget_cny: Number.isFinite(budget) ? round2(budget) : null,
    binding_limit: binding,
    equity_basis: snapshot.equity_basis
  };
}

/**
 * @param {number} price post-slippage fill price
 * @param {number} requestedShares what the caller asked for (one lot in backtest)
 */
function resolveBuyShares(state, symbol, price, requestedShares, options = {}) {
  const lot = Number(config.min_lot_size) || 100;
  const mode = resolveSizingMode(options.mode);
  const budget = resolveBuyBudget(state, symbol, options);
  const base = {
    mode,
    lot,
    requested_shares: Number(requestedShares) || 0,
    ...budget
  };

  if (mode === SIZING_MODE.FIXED_LOT) {
    return { ...base, shares: Number(requestedShares) || 0, resized: false };
  }

  const px = Number(price);
  if (!Number.isFinite(px) || px <= 0 || budget.budget_cny == null) {
    return { ...base, shares: 0, resized: true };
  }
  const feeAllowance = Math.max(
    Number(config.brokerage_min_fee) || 0,
    Math.max(0, budget.budget_cny) * (Number(config.brokerage_fee_rate) || 0)
  );
  const usable = budget.budget_cny - feeAllowance;
  const lots = Math.floor(usable / px / lot);
  const shares = lots > 0 ? lots * lot : 0;
  return { ...base, shares, resized: shares !== (Number(requestedShares) || 0) };
}

/**
 * Shares a SELL signal should offer. fixed_lot keeps the historical one lot;
 * risk_budget exits the whole sellable position so budget-sized buys can be
 * fully unwound instead of leaving a remainder behind.
 */
function resolveSellShares(state, symbol, modeOverride) {
  const lot = Number(config.min_lot_size) || 100;
  if (resolveSizingMode(modeOverride) === SIZING_MODE.FIXED_LOT) return lot;
  const position = state.positions?.[symbol] || {};
  const available = Number(
    position.availableToSellShares != null ? position.availableToSellShares : position.shares
  );
  if (!Number.isFinite(available) || available < lot) return lot;
  return Math.floor(available / lot) * lot;
}

module.exports = {
  SIZING_MODE,
  resolveSizingMode,
  resolveBuyBudget,
  resolveBuyShares,
  resolveSellShares
};
