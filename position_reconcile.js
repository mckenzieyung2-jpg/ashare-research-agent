/**
 * Derive human mirror positions from human_ledger + optional auto-sync to paper_state.
 */
const { loadHumanLedger } = require("./human_ledger");
const { loadState, saveState } = require("./paper_executor");
const { normalizePosition } = require("./a_share_limits");
const config = require("./config.json");

function derivePositionsFromTrades(trades) {
  const positions = {};
  const sorted = [...(trades || [])].sort((a, b) => {
    const ta = a.timestamp || 0;
    const tb = b.timestamp || 0;
    if (ta !== tb) return ta - tb;
    return String(a.date).localeCompare(String(b.date));
  });

  for (const t of sorted) {
    const sym = String(t.symbol || "").toUpperCase();
    if (!sym) continue;
    const cur = normalizePosition(
      positions[sym] || { shares: 0, avgPrice: 0, lastBuyDate: null, availableToSellShares: 0, sameDayLockedShares: 0 }
    );
    const shares = Math.floor(Number(t.shares));
    const price = Number(t.price);
    if (!(shares > 0) || !(price > 0)) continue;

    if (String(t.action).toUpperCase() === "BUY") {
      const newShares = cur.shares + shares;
      const totalCost = cur.avgPrice * cur.shares + shares * price;
      positions[sym] = normalizePosition({
        shares: newShares,
        avgPrice: Number((totalCost / newShares).toFixed(4)),
        lastBuyDate: String(t.date).slice(0, 10),
        availableToSellShares: cur.availableToSellShares,
        sameDayLockedShares: cur.sameDayLockedShares
      });
    } else if (String(t.action).toUpperCase() === "SELL") {
      const sell = Math.min(shares, cur.shares);
      const remain = cur.shares - sell;
      if (remain <= 0) {
        delete positions[sym];
      } else {
        positions[sym] = normalizePosition({
          shares: remain,
          avgPrice: cur.avgPrice,
          lastBuyDate: cur.lastBuyDate,
          availableToSellShares: Math.min(cur.availableToSellShares, remain),
          sameDayLockedShares: Math.max(0, Math.min(cur.sameDayLockedShares, remain))
        });
      }
    }
  }
  return positions;
}

function snapshotPositions(state) {
  const out = {};
  for (const [sym, raw] of Object.entries(state?.positions || {})) {
    const p = normalizePosition(raw);
    out[sym] = {
      shares: p.shares,
      avgPrice: p.avgPrice,
      lastBuyDate: p.lastBuyDate,
      availableToSellShares: p.availableToSellShares
    };
  }
  return out;
}

function diffPositions(paper, derived) {
  const all = new Set([...Object.keys(paper), ...Object.keys(derived)]);
  const mismatches = [];
  for (const sym of all) {
    const a = paper[sym];
    const b = derived[sym];
    if (!a && b) mismatches.push({ symbol: sym, issue: "missing_in_paper_state", derived: b });
    else if (a && !b) mismatches.push({ symbol: sym, issue: "extra_in_paper_state", paper: a });
    else if (a && b && (a.shares !== b.shares || Math.abs(a.avgPrice - b.avgPrice) > 0.0001)) {
      mismatches.push({ symbol: sym, issue: "shares_or_cost_mismatch", paper: a, derived: b });
    }
  }
  return mismatches;
}

function reconcilePaperFromLedger(options = {}) {
  const ledger = loadHumanLedger();
  const derived = derivePositionsFromTrades(ledger.trades);
  const paper = loadState();
  const paperSnap = snapshotPositions(paper);
  const mismatches = diffPositions(paperSnap, derived);

  let applied = false;
  if (options.apply === true && ledger.trades.length) {
    const next = {
      cash: options.cash != null ? Number(options.cash) : paper.cash,
      positions: derived,
      tradeDates: paper.tradeDates || []
    };
    saveState(next);
    applied = true;
  }

  return {
    ok: true,
    banner: "SIMULATION ONLY / PAPER TRADE",
    ledger_trades: ledger.trades.length,
    derived_symbols: Object.keys(derived),
    paper_symbols: Object.keys(paperSnap),
    mismatches,
    in_sync: mismatches.length === 0,
    applied,
    hint:
      mismatches.length && !applied
        ? "Run: node index.js reconcile-positions apply  (or sync-positions manually)"
        : applied
          ? "paper_state.json updated from human_ledger trades"
          : "Ledger and paper_state match"
  };
}

module.exports = {
  derivePositionsFromTrades,
  reconcilePaperFromLedger
};
