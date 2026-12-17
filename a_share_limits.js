/**
 * A-share limit-up/down and liquidity truncation helpers.
 */
const config = require("./config.json");

function constraintsEnabled() {
  const c = config.execution_constraints || {};
  return {
    t1: c.t1_enabled !== false,
    limits: c.limit_up_down_enabled !== false
  };
}

function getLimitPct(symbol, name) {
  const sym = String(symbol || "").toUpperCase();
  const nm = String(name || "");
  if (/ST/i.test(nm)) return 0.05;
  if (/^300\d{3}\.SZ$/.test(sym) || /^688\d{3}\.SH$/.test(sym)) return 0.2;
  return 0.1;
}

function roundPrice(px) {
  return Number(px.toFixed(2));
}

function calcLimitPrices(prevClose, limitPct) {
  if (!Number.isFinite(prevClose) || prevClose <= 0) return { limitUp: null, limitDown: null };
  const up = roundPrice(prevClose * (1 + limitPct));
  const down = roundPrice(prevClose * (1 - limitPct));
  return { limitUp: up, limitDown: down };
}

function nearLimit(price, limitPrice, tolerance = 0.002) {
  if (!Number.isFinite(price) || !Number.isFinite(limitPrice) || limitPrice <= 0) return false;
  return Math.abs(price - limitPrice) / limitPrice <= tolerance;
}

function isOneWordBar(bar, prevClose) {
  if (!bar || !Number.isFinite(prevClose) || prevClose <= 0) return false;
  const rangePct = (bar.high - bar.low) / prevClose;
  const vol = bar.volume || 0;
  return rangePct < 0.003 || vol <= 0;
}

function isLimitUpLocked(bar, prevClose, symbol, name) {
  const { limitUp } = calcLimitPrices(prevClose, getLimitPct(symbol, name));
  if (!limitUp) return false;
  return nearLimit(bar.close, limitUp) && isOneWordBar(bar, prevClose);
}

function isLimitDownLocked(bar, prevClose, symbol, name) {
  const { limitDown } = calcLimitPrices(prevClose, getLimitPct(symbol, name));
  if (!limitDown) return false;
  return nearLimit(bar.close, limitDown) && isOneWordBar(bar, prevClose);
}

function checkLiquidityForOrder(action, bar, prevClose, symbol, name) {
  const { limits } = constraintsEnabled();
  if (!limits) return { allowed: true, reason: null, limit_type: null };

  if (action === "BUY" && isLimitUpLocked(bar, prevClose, symbol, name)) {
    return {
      allowed: false,
      reason: "limit_up_locked_no_liquidity",
      limit_type: "limit_up",
      prev_close: prevClose,
      close: bar?.close,
      volume: bar?.volume
    };
  }
  if (action === "SELL" && isLimitDownLocked(bar, prevClose, symbol, name)) {
    return {
      allowed: false,
      reason: "limit_down_locked_no_liquidity",
      limit_type: "limit_down",
      prev_close: prevClose,
      close: bar?.close,
      volume: bar?.volume
    };
  }
  return { allowed: true, reason: null, limit_type: null };
}

function normalizePosition(pos) {
  if (!pos) return null;
  const shares = Number(pos.shares) || 0;
  const locked = Number(pos.sameDayLockedShares) || 0;
  const available =
    pos.availableToSellShares != null
      ? Number(pos.availableToSellShares)
      : Math.max(0, shares - locked);
  return {
    ...pos,
    shares,
    sameDayLockedShares: locked,
    availableToSellShares: Math.max(0, Math.min(shares, available))
  };
}

function unlockPositionsForNewDay(state) {
  for (const sym of Object.keys(state.positions || {})) {
    const p = normalizePosition(state.positions[sym]);
    p.sameDayLockedShares = 0;
    p.availableToSellShares = p.shares;
    state.positions[sym] = p;
  }
}

function applyBuyToPosition(pos, shares, day) {
  const p = normalizePosition(pos || { shares: 0, avgPrice: 0, lastBuyDate: null });
  p.sameDayLockedShares = (p.sameDayLockedShares || 0) + shares;
  p.lastBuyDate = day;
  p.availableToSellShares = Math.max(0, p.shares - p.sameDayLockedShares);
  return p;
}

function applySellToPosition(pos, shares) {
  const p = normalizePosition(pos);
  p.shares -= shares;
  p.sameDayLockedShares = Math.max(0, (p.sameDayLockedShares || 0) - Math.min(shares, p.sameDayLockedShares || 0));
  p.availableToSellShares = Math.max(0, p.shares - (p.sameDayLockedShares || 0));
  if (p.shares <= 0) return null;
  return p;
}

module.exports = {
  constraintsEnabled,
  getLimitPct,
  calcLimitPrices,
  nearLimit,
  isLimitUpLocked,
  isLimitDownLocked,
  checkLiquidityForOrder,
  normalizePosition,
  unlockPositionsForNewDay,
  applyBuyToPosition,
  applySellToPosition
};
