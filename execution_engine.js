/**
 * Shared fill pipeline for backtest and paper.
 * Callers own regime gating, lot sizing, journaling, and retry-vs-drop policy.
 */
const { checkRisk } = require("./risk_governor");
const {
  checkLiquidityForOrder,
  normalizePosition,
  applyBuyToPosition,
  applySellToPosition
} = require("./a_share_limits");
const { calcCosts, applyExecutionPrice } = require("./execution_costs");
const { STATUS, createOrder, markFilled, markRejected } = require("./order_model");
const { resolveFillPrice } = require("./fill_matching");
const { resolveBuyShares } = require("./position_sizing");
const { computeAccountEquity } = require("./account_equity");
const { checkBarIntegrity, checkBarTurnover } = require("./bar_integrity");

function round2(n) {
  return Number(Number(n).toFixed(2));
}

function decisionBase(action, fillRule, order) {
  return {
    side: action,
    fill_rule: fillRule,
    filled: false,
    status: STATUS.REJECTED,
    price: null,
    shares: null,
    reference_price: null,
    liquidity: null,
    risk: null,
    match: null,
    blocked_stage: null,
    blocked_reason: null,
    fill: null,
    order
  };
}

function reject(base, order, stage, reason, extra = {}) {
  const rejected = markRejected(order, stage, reason);
  return {
    ...base,
    ...extra,
    filled: false,
    status: STATUS.REJECTED,
    blocked_stage: stage,
    blocked_reason: reason,
    order: rejected
  };
}

/**
 * Attempt to fill against `state` in place.
 *
 * @param {object} state cash/positions/tradeDates
 * @param {object} request
 * @param {string} request.action BUY|SELL
 * @param {string} request.symbol
 * @param {number} request.shares
 * @param {string} request.day fill session date (position lastBuyDate)
 * @param {object} request.bar fill bar
 * @param {number} request.prevClose
 * @param {number} [request.referencePrice]
 * @param {object} request.fp fee profile
 * @param {Function} [request.quoteFetcher]
 * @param {string} [request.name] symbol name for ST limit bands
 * @param {string} [request.asOfDate] risk as-of date (defaults to day)
 * @param {string} [request.tradeTimestamp] tradeDates entry
 * @param {boolean} [request.requireFullRequestedShares=true] backtest: reject if book < requested
 * @param {object} [request.order] existing PENDING order
 */
function attemptFill(state, request = {}) {
  const action = String(request.action || "").toUpperCase();
  const symbol = String(request.symbol || "").toUpperCase();
  const requestedShares = Number(request.shares) || 0;
  const day = request.day;
  const bar = request.bar || {};
  const prevClose = request.prevClose;
  const fp = request.fp;
  const fillMatching = request.fillMatching;
  const order = request.order || createOrder({
    action,
    symbol,
    shares: requestedShares,
    signalDate: request.signalDate
  });

  const integrity = checkBarIntegrity(bar, { enabled: request.barIntegrityGate });
  if (!integrity.ok) {
    console.warn(`[EXEC] bar_rejected: ${symbol} ${action} on ${day} (${integrity.reason})`);
    return reject(decisionBase(action, request.fillRule || "t1_bar_cross", order), order, "data", integrity.reason);
  }

  const priced = resolveFillPrice(action, bar, prevClose, {
    fillMatching,
    referencePrice: request.referencePrice,
    limitPrice: request.limitPrice ?? prevClose,
    symbol,
    name: request.name
  });
  const fillRule = priced.fill_rule || request.fillRule || "t1_bar_cross";
  const base = decisionBase(action, fillRule, order);
  base.match = {
    matching: priced.matching || null,
    limit_price: priced.limit_price ?? null,
    crossed: priced.ok === true,
    reason: priced.reason || null,
    bar_low: priced.bar_low ?? null,
    bar_high: priced.bar_high ?? null
  };

  const liquidity = checkLiquidityForOrder(action, bar, prevClose, symbol, request.name);
  base.liquidity = liquidity;
  if (!liquidity.allowed) {
    console.warn(
      `[EXEC] liquidity_truncated: ${symbol} ${action} blocked on ${day} (${liquidity.reason}) prev_close=${prevClose} close=${bar.close}`
    );
    return reject(base, order, "liquidity", liquidity.reason, { liquidity });
  }

  // Not limit-locked yet still no turnover: a suspension or a data hole.
  const traded = checkBarTurnover(bar, { enabled: request.barIntegrityGate });
  if (!traded.ok) {
    console.warn(`[EXEC] bar_rejected: ${symbol} ${action} on ${day} (${traded.reason})`);
    return reject(base, order, "data", traded.reason, { liquidity });
  }

  let shares = requestedShares;
  if (action === "SELL") {
    const pos = normalizePosition(state.positions[symbol]);
    const requireFull = request.requireFullRequestedShares !== false;
    if (!pos || pos.shares < (requireFull ? shares : 1)) {
      return reject(base, order, "position", "no_position_or_below_lot", { liquidity });
    }
    if (shares > pos.availableToSellShares) {
      console.warn(
        `[EXEC] t1_lock: ${symbol} sell ${shares} capped to available=${pos.availableToSellShares} on ${day}`
      );
      shares = pos.availableToSellShares;
    }
    if (!requireFull && shares > pos.shares) shares = pos.shares;
    if (shares <= 0) {
      return reject(base, order, "t1_lock", "t1_no_shares_available_to_sell", { liquidity });
    }
  }

  if (!priced.ok) {
    console.warn(
      `[EXEC] match_blocked: ${symbol} ${action} on ${day} (${priced.reason}) limit=${priced.limit_price} low=${bar.low} high=${bar.high} open=${bar.open}`
    );
    return reject(base, order, priced.blocked_stage || "match", priced.reason || "limit_not_crossed", {
      liquidity,
      reference_price: Number.isFinite(Number(priced.raw_price)) ? Number(priced.raw_price) : null
    });
  }

  const referencePrice = Number(priced.raw_price);
  base.reference_price = referencePrice;
  // open_slip has no limit semantics; only bar_cross orders carry a real limit.
  const execLimit = priced.matching === "bar_cross" ? priced.limit_price : null;
  const exec = applyExecutionPrice(action, referencePrice, fp, bar, { limitPrice: execLimit });
  const price = exec.price;

  const riskOptions = request.quoteFetcher ? { quoteFetcher: request.quoteFetcher } : {};
  if (action === "BUY") {
    // One pre-trade snapshot feeds both sizing and the risk check.
    riskOptions.equitySnapshot = computeAccountEquity(state, riskOptions);
    const sized = resolveBuyShares(state, symbol, price, shares, {
      ...riskOptions,
      mode: request.sizingMode
    });
    base.sizing = sized;
    shares = sized.shares;
    if (!(shares > 0)) {
      return reject(base, order, "sizing", `no_budget_for_one_lot:${sized.binding_limit || "unknown"}`, {
        liquidity,
        reference_price: referencePrice
      });
    }
  }

  const notional = round2(shares * price);
  const costs = calcCosts(action, notional, fp);
  const asOfDate = request.asOfDate || day;
  const riskOrder = { action, symbol, shares, price, notional, fee_total: costs.total };
  const risk = checkRisk(riskOrder, state, asOfDate, riskOptions);
  base.risk = risk;
  if (!risk.pass) {
    const t1Blocked = (risk.reasons || []).some((r) => String(r).includes("T+1"));
    return reject(base, order, t1Blocked ? "t1_lock" : "risk", risk.reasons.join("; ") || "risk_rejected", {
      liquidity,
      risk,
      reference_price: base.reference_price
    });
  }

  if (action === "BUY") {
    const cashNeed = round2(notional + costs.total);
    if (state.cash < cashNeed) {
      return reject(base, order, "cash", "insufficient_cash", {
        liquidity,
        risk,
        reference_price: base.reference_price
      });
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
    state.cash = round2(state.cash - cashNeed);
  } else {
    const pos = normalizePosition(state.positions[symbol]);
    const next = applySellToPosition(pos, shares);
    if (!next) delete state.positions[symbol];
    else state.positions[symbol] = next;
    state.cash = round2(state.cash + notional - costs.total);
  }

  const tradeTimestamp = request.tradeTimestamp || `${day}T12:00:00.000Z`;
  state.tradeDates = Array.isArray(state.tradeDates) ? state.tradeDates : [];
  state.tradeDates.push(tradeTimestamp);

  const fill = {
    date: day,
    action,
    symbol,
    price,
    shares,
    notional,
    fee_total: costs.total,
    brokerage: costs.brokerage,
    stamp_duty: costs.stamp_duty,
    slippage_rate: exec.slippage_rate_applied,
    slippage_clamped_at_limit: exec.slippage_clamped_at_limit === true,
    reference_price: referencePrice,
    limit_price: priced.limit_price ?? null,
    close_price: Number.isFinite(Number(bar.close)) ? Number(bar.close) : null,
    fill_rule: fillRule
  };
  const filledOrder = markFilled(order, fill);

  return {
    ...base,
    filled: true,
    status: STATUS.FILLED,
    price,
    shares,
    reference_price: referencePrice,
    blocked_stage: null,
    blocked_reason: null,
    liquidity,
    risk,
    fill,
    order: filledOrder
  };
}

module.exports = {
  attemptFill
};
