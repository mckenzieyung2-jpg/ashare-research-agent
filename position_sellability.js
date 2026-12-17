/**
 * Rebuild paper positions from human_ledger trades with correct T+1 sellability.
 */
const {
  normalizePosition,
  applyBuyToPosition,
  applySellToPosition
} = require("./a_share_limits");

function sortTradesChronologically(trades) {
  return [...(trades || [])].sort((a, b) => {
    const ta = a.timestamp || 0;
    const tb = b.timestamp || 0;
    if (ta !== tb) return ta - tb;
    const da = String(a.date || "").slice(0, 10);
    const db = String(b.date || "").slice(0, 10);
    if (da !== db) return da.localeCompare(db);
    return String(a.symbol || "").localeCompare(String(b.symbol || ""));
  });
}

function tradeDateYmd(trade) {
  return String(trade.date || "").slice(0, 10);
}

function rollSessionForNewDay(positions, tradeDate) {
  for (const sym of Object.keys(positions)) {
    const p = normalizePosition(positions[sym]);
    if (!p || p.shares <= 0) continue;
    if (p.lastBuyDate && String(p.lastBuyDate).slice(0, 10) < tradeDate) {
      p.sameDayLockedShares = 0;
      p.availableToSellShares = p.shares;
      positions[sym] = p;
    }
  }
}

function emptyPosition() {
  return normalizePosition({
    shares: 0,
    avgPrice: 0,
    lastBuyDate: null,
    availableToSellShares: 0,
    sameDayLockedShares: 0
  });
}

function rebuildPositionsFromTrades(trades, options = {}) {
  const positions = {};
  const warnings = [];
  const sorted = sortTradesChronologically(trades);
  let lastSessionDate = null;

  for (const t of sorted) {
    const sym = String(t.symbol || "").toUpperCase();
    if (!sym) continue;
    const tradeDate = tradeDateYmd(t);
    if (!tradeDate) continue;

    if (lastSessionDate && tradeDate > lastSessionDate) {
      rollSessionForNewDay(positions, tradeDate);
    }
    lastSessionDate = tradeDate;

    const shares = Math.floor(Number(t.shares));
    const price = Number(t.price);
    if (!(shares > 0) || !(price > 0)) continue;

    const action = String(t.action || "").toUpperCase();
    let cur = normalizePosition(positions[sym] || emptyPosition());

    if (action === "BUY") {
      const newShares = cur.shares + shares;
      const totalCost = cur.avgPrice * cur.shares + shares * price;
      const base = {
        shares: newShares,
        avgPrice: Number((totalCost / newShares).toFixed(4)),
        lastBuyDate: tradeDate,
        last_mark_price: Number(price.toFixed(4))
      };
      positions[sym] = applyBuyToPosition(base, shares, tradeDate);
    } else if (action === "SELL") {
      if (cur.shares <= 0) {
        warnings.push({
          symbol: sym,
          code: "sell_without_position",
          requested: shares,
          message: `SELL ${shares} ${sym} ignored: no position`
        });
        continue;
      }
      const avail = cur.availableToSellShares ?? Math.max(0, cur.shares - (cur.sameDayLockedShares || 0));
      let sellQty = Math.min(shares, cur.shares);
      if (sellQty > avail) {
        warnings.push({
          symbol: sym,
          code: "sell_exceeds_available",
          requested: shares,
          available: avail,
          clamped_to: avail,
          date: tradeDate,
          message: `SELL ${shares} ${sym} capped to available ${avail} (T+1)`
        });
        sellQty = avail;
      }
      if (sellQty <= 0) {
        warnings.push({
          symbol: sym,
          code: "sell_blocked_t1",
          requested: shares,
          date: tradeDate,
          message: `SELL ${shares} ${sym} blocked: no shares available to sell on ${tradeDate}`
        });
        continue;
      }
      const next = applySellToPosition(cur, sellQty);
      if (!next) delete positions[sym];
      else positions[sym] = next;
    }
  }

  const out = {};
  for (const [sym, raw] of Object.entries(positions)) {
    const p = normalizePosition(raw);
    if (p && p.shares > 0) out[sym] = p;
  }
  return { positions: out, warnings };
}

function tradeDatesFromTrades(trades) {
  return sortTradesChronologically(trades).map((t) => {
    if (t.executed_at) return String(t.executed_at);
    if (t.timestamp != null && Number.isFinite(Number(t.timestamp))) {
      return new Date(Number(t.timestamp)).toISOString();
    }
    const d = tradeDateYmd(t);
    return d ? `${d}T12:00:00.000Z` : new Date().toISOString();
  });
}

function derivePositionsFromTrades(trades) {
  return rebuildPositionsFromTrades(trades).positions;
}

module.exports = {
  sortTradesChronologically,
  rollSessionForNewDay,
  rebuildPositionsFromTrades,
  tradeDatesFromTrades,
  derivePositionsFromTrades
};
