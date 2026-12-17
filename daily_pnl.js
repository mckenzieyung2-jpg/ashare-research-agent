/**
 * Daily PnL split for backtest observability.
 * Slippage is already inside fill price — reported separately, not subtracted again.
 */
function round4(n) {
  return Number(Number(n).toFixed(4));
}

function round2(n) {
  return Number(Number(n).toFixed(2));
}

function computeDailyPnl({ date, startShares, close, preClose, fills = [] } = {}) {
  const start = Number(startShares) || 0;
  const px = Number(close);
  const prev = Number(preClose);
  const holding_pnl =
    Number.isFinite(px) && Number.isFinite(prev) ? round4(start * (px - prev)) : 0;

  let trading_pnl = 0;
  let commission = 0;
  let slippage_cny = 0;
  const endShares = start + fills.reduce((acc, fill) => {
    const qty = Number(fill.shares) || 0;
    const action = String(fill.action || "").toUpperCase();
    return acc + (action === "BUY" ? qty : action === "SELL" ? -qty : 0);
  }, 0);

  for (const fill of fills) {
    const qty = Number(fill.shares) || 0;
    const action = String(fill.action || "").toUpperCase();
    const fillPx = Number(fill.price);
    const posChange = action === "BUY" ? qty : action === "SELL" ? -qty : 0;
    if (Number.isFinite(px) && Number.isFinite(fillPx)) {
      trading_pnl += posChange * (px - fillPx);
    }
    commission += Number(fill.fee_total) || 0;
    const ref = Number(fill.reference_price);
    if (Number.isFinite(fillPx) && Number.isFinite(ref)) {
      slippage_cny += Math.abs(fillPx - ref) * qty;
    }
  }

  return {
    date: date || null,
    start_shares: start,
    end_shares: endShares,
    holding_pnl,
    trading_pnl: round4(trading_pnl),
    commission: round4(commission),
    slippage_cny: round4(slippage_cny),
    net_pnl: round2(holding_pnl + trading_pnl - commission)
  };
}

function summarizeDailyPnl(rows = []) {
  const sum = (key) => round4(rows.reduce((a, r) => a + (Number(r[key]) || 0), 0));
  return {
    holding_pnl: sum("holding_pnl"),
    trading_pnl: sum("trading_pnl"),
    commission: sum("commission"),
    slippage_cny: sum("slippage_cny"),
    net_pnl: round2(rows.reduce((a, r) => a + (Number(r.net_pnl) || 0), 0)),
    days: rows.length
  };
}

module.exports = {
  computeDailyPnl,
  summarizeDailyPnl
};
