const { loadState, saveState } = require("./paper_executor");
const { normalizePosition } = require("./a_share_limits");

const SYMBOL_RE = /^[0-9]{6}\.(SH|SZ)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeSymbol(symbol) {
  return String(symbol || "").toUpperCase().trim();
}

function toNumber(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function validateHolding(row) {
  const symbol = normalizeSymbol(row.symbol);
  if (!SYMBOL_RE.test(symbol)) throw new Error(`Invalid symbol format: ${row.symbol}`);
  const shares = Math.floor(toNumber(row.shares));
  if (!(shares > 0)) throw new Error(`Invalid shares for ${symbol}`);
  const avgPrice = toNumber(row.avg_price, NaN);
  if (!(avgPrice > 0)) throw new Error(`Invalid avg_price for ${symbol}`);
  const lastBuyDate = row.last_buy_date ? String(row.last_buy_date) : null;
  if (lastBuyDate && !DATE_RE.test(lastBuyDate)) throw new Error(`Invalid last_buy_date for ${symbol}`);
  const availableToSell =
    row.available_to_sell_shares != null
      ? Math.floor(toNumber(row.available_to_sell_shares))
      : shares;
  return {
    symbol,
    shares,
    avgPrice: Number(avgPrice.toFixed(4)),
    lastBuyDate,
    availableToSellShares: Math.max(0, Math.min(shares, availableToSell)),
    sameDayLockedShares: Math.max(0, shares - Math.max(0, Math.min(shares, availableToSell)))
  };
}

function syncPositions(payload = {}) {
  const state = loadState();
  const rows = Array.isArray(payload.positions) ? payload.positions : [];
  if (!rows.length) {
    throw new Error("positions must be a non-empty array");
  }
  const cleaned = rows.map(validateHolding);
  const nextPositions = {};
  for (const item of cleaned) {
    nextPositions[item.symbol] = normalizePosition({
      shares: item.shares,
      avgPrice: item.avgPrice,
      lastBuyDate: item.lastBuyDate || null,
      availableToSellShares: item.availableToSellShares,
      sameDayLockedShares: item.sameDayLockedShares
    });
  }
  const nextCash = payload.cash === undefined ? state.cash : Number(toNumber(payload.cash, state.cash).toFixed(2));
  if (nextCash < 0) throw new Error("cash must be >= 0");
  const nextState = {
    cash: nextCash,
    positions: nextPositions,
    tradeDates: Array.isArray(state.tradeDates) ? state.tradeDates : []
  };
  saveState(nextState);
  return {
    ok: true,
    banner: "SIMULATION ONLY / PAPER TRADE",
    message: "Positions synced into local paper_state",
    synced_symbols: Object.keys(nextPositions),
    state: nextState
  };
}

module.exports = {
  syncPositions
};
