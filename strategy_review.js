const { readTrades } = require("./trade_journal");

function calcRoundTripStats(trades) {
  const lotsBySymbol = {};
  let closedRoundTrips = 0;
  let winningRoundTrips = 0;
  let losingRoundTrips = 0;
  let flatRoundTrips = 0;
  let realizedPnl = 0;

  for (const t of trades) {
    if (!lotsBySymbol[t.symbol]) lotsBySymbol[t.symbol] = [];
    if (t.action === "BUY") {
      lotsBySymbol[t.symbol].push({
        shares: t.shares,
        price: t.price
      });
      continue;
    }

    if (t.action !== "SELL") continue;
    let remainSellShares = t.shares;
    const buyLots = lotsBySymbol[t.symbol];

    while (remainSellShares > 0 && buyLots.length > 0) {
      const lot = buyLots[0];
      const matchedShares = Math.min(remainSellShares, lot.shares);
      const pnl = (t.price - lot.price) * matchedShares;
      realizedPnl += pnl;
      closedRoundTrips += 1;
      if (pnl > 0) winningRoundTrips += 1;
      else if (pnl < 0) losingRoundTrips += 1;
      else flatRoundTrips += 1;

      lot.shares -= matchedShares;
      remainSellShares -= matchedShares;
      if (lot.shares === 0) buyLots.shift();
    }
  }

  const openPositionsBySymbol = {};
  for (const [symbol, lots] of Object.entries(lotsBySymbol)) {
    const shares = lots.reduce((acc, lot) => acc + lot.shares, 0);
    if (shares > 0) openPositionsBySymbol[symbol] = shares;
  }

  const successRate = closedRoundTrips > 0 ? winningRoundTrips / closedRoundTrips : null;
  return {
    closed_round_trips: closedRoundTrips,
    winning_round_trips: winningRoundTrips,
    losing_round_trips: losingRoundTrips,
    flat_round_trips: flatRoundTrips,
    success_rate: successRate === null ? null : Number((successRate * 100).toFixed(2)),
    realized_pnl_placeholder: Number(realizedPnl.toFixed(2)),
    open_positions_by_symbol: openPositionsBySymbol
  };
}

function reviewStrategy() {
  const trades = readTrades();
  if (trades.length === 0) {
    return {
      totalTrades: 0,
      recentTrade: null,
      bySymbol: {},
      pnlPlaceholder: "No trades yet",
      roundTripStats: {
        closed_round_trips: 0,
        winning_round_trips: 0,
        losing_round_trips: 0,
        flat_round_trips: 0,
        success_rate: null,
        realized_pnl_placeholder: 0,
        open_positions_by_symbol: {}
      },
      riskWarnings: ["No simulated trades recorded yet"],
      disclaimer: "Simulation only. This is not real return."
    };
  }

  const bySymbol = {};
  let buyNotional = 0;
  let sellNotional = 0;

  for (const t of trades) {
    if (!bySymbol[t.symbol]) bySymbol[t.symbol] = { buys: 0, sells: 0, notional: 0 };
    if (t.action === "BUY") {
      bySymbol[t.symbol].buys += 1;
      buyNotional += t.notional;
    }
    if (t.action === "SELL") {
      bySymbol[t.symbol].sells += 1;
      sellNotional += t.notional;
    }
    bySymbol[t.symbol].notional = Number((bySymbol[t.symbol].notional + t.notional).toFixed(2));
  }

  const pnlPlaceholder = Number((sellNotional - buyNotional).toFixed(2));
  const roundTripStats = calcRoundTripStats(trades);
  const riskWarnings = [];
  if (trades.length >= 20) riskWarnings.push("Large number of simulated trades; review overtrading risk.");
  if (pnlPlaceholder < 0) riskWarnings.push("Placeholder PnL is negative; review signal quality and risk limits.");
  if (roundTripStats.success_rate !== null && roundTripStats.success_rate < 50) {
    riskWarnings.push("Round-trip success rate below 50%; review entry/exit rules.");
  }
  if (roundTripStats.closed_round_trips === 0) {
    riskWarnings.push("No closed round-trip yet; success rate unavailable until at least one BUY->SELL cycle.");
  }
  riskWarnings.push("PnL is simplified placeholder, not mark-to-market performance.");

  return {
    totalTrades: trades.length,
    recentTrade: trades[trades.length - 1],
    bySymbol,
    pnlPlaceholder,
    roundTripStats,
    riskWarnings,
    disclaimer: "Simulation only. This is not real return."
  };
}

function buildReviewTextSummary(review) {
  const rts = review.roundTripStats || {};
  const total = rts.closed_round_trips || 0;
  const win = rts.winning_round_trips || 0;
  const rateText =
    rts.success_rate === null || rts.success_rate === undefined
      ? "N/A (no closed round-trip yet)"
      : `${rts.success_rate.toFixed(2)}% (${win}/${total})`;

  const lines = [
    "=== REVIEW SUMMARY (PAPER TRADE / SIMULATION ONLY) ===",
    `Total trades: ${review.totalTrades}`,
    `Round-trip success rate: ${rateText}`,
    `Round-trip realized pnl placeholder: ${rts.realized_pnl_placeholder ?? 0}`,
    `Risk warnings: ${review.riskWarnings.length}`
  ];
  return lines.join("\n");
}

module.exports = {
  reviewStrategy,
  buildReviewTextSummary,
  calcRoundTripStats
};
