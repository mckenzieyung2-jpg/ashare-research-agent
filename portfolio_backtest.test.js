const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { runPortfolioBacktest } = require("./portfolio_backtest");
const { buildIndicatorCache, buildDateIndex } = require("./indicator_cache");

function makeBars(n = 40, startPx = 10) {
  const rows = [];
  let px = startPx;
  const start = Date.UTC(2024, 0, 1);
  for (let i = 0; i < n; i += 1) {
    px *= 1.001;
    const date = new Date(start + i * 86400000).toISOString().slice(0, 10);
    rows.push({
      date,
      open: Number((px * 0.999).toFixed(4)),
      high: Number((px * 1.01).toFixed(4)),
      low: Number((px * 0.99).toFixed(4)),
      close: Number(px.toFixed(4)),
      volume: 1_000_000,
      amount: 50_000_000
    });
  }
  return rows;
}

describe("portfolio_backtest", () => {
  it("shares one cash account and processes sells before buys", () => {
    const a = "600001.SH";
    const b = "600002.SH";
    const barsA = makeBars(40, 10);
    const barsB = makeBars(40, 10);
    const result = runPortfolioBacktest([a, b], barsA[0].date, barsA[barsA.length - 1].date, "multi_factor", {
      barsBySymbol: { [a]: barsA, [b]: barsB },
      sources: { [a]: "unit", [b]: "unit" },
      indicatorCaches: { [a]: buildIndicatorCache(barsA), [b]: buildIndicatorCache(barsB) },
      dateIndexes: { [a]: buildDateIndex(barsA), [b]: buildDateIndex(barsB) },
      fillMatching: "open_slip",
      initialCash: 10000,
      maxOpenPositions: 8,
      signalResolver: (_strategy, _bars, _source, _state, options) => {
        if (options.endIndex === 29) return { action: "BUY" };
        return { action: "HOLD" };
      }
    });
    assert.equal(result.shared_capital, true);
    assert.equal(result.symbols.length, 2);
    assert.ok(result.trade_count >= 1);
    assert.ok(result.final_equity <= 10000 || result.trade_count >= 1);
    assert.equal(result.execution.fill_order, "sells_then_buys_by_signal_rank");
    const buyNotional = result.trades_preview
      .filter((t) => t.action === "BUY")
      .reduce((s, t) => s + t.notional + t.fee_total, 0);
    assert.ok(buyNotional > 0);
    assert.ok(result.cash + buyNotional <= 10000 + 1);
  });

  it("does not open a new name when max_open_positions is reached", () => {
    const a = "600001.SH";
    const b = "600002.SH";
    const barsA = makeBars(40, 10);
    const barsB = makeBars(40, 10);
    const result = runPortfolioBacktest([a, b], barsA[0].date, barsA.at(-1).date, "multi_factor", {
      barsBySymbol: { [a]: barsA, [b]: barsB },
      sources: { [a]: "unit", [b]: "unit" },
      fillMatching: "open_slip",
      initialCash: 10000,
      maxOpenPositions: 1,
      signalResolver: (_strategy, _bars, _source, _state, options) => (
        options.endIndex === 29 ? { action: "BUY" } : { action: "HOLD" }
      )
    });
    const buySymbols = new Set(result.trades_preview.filter((t) => t.action === "BUY").map((t) => t.symbol));
    assert.equal(buySymbols.size, 1);
    assert.ok(result.skipped_max_positions >= 1);
  });

  it("processes SELL before BUY on the same fill day", () => {
    const a = "600001.SH";
    const b = "600002.SH";
    const barsA = makeBars(40, 10);
    const barsB = makeBars(40, 10);
    const result = runPortfolioBacktest([a, b], barsA[0].date, barsA.at(-1).date, "multi_factor", {
      barsBySymbol: { [a]: barsA, [b]: barsB },
      sources: { [a]: "unit-a", [b]: "unit-b" },
      fillMatching: "open_slip",
      initialCash: 10000,
      maxOpenPositions: 8,
      signalResolver: (_strategy, _bars, source, _state, options) => {
        if (options.endIndex === 29 && source === "unit-a") return { action: "BUY" };
        if (options.endIndex === 30 && source === "unit-a") return { action: "SELL" };
        if (options.endIndex === 30 && source === "unit-b") return { action: "BUY" };
        return { action: "HOLD" };
      }
    });
    const actions = result.trades_preview.map((t) => `${t.date}:${t.symbol}:${t.action}`);
    const sellIdx = actions.findIndex((row) => row.includes("600001.SH:SELL"));
    const buyBIdx = actions.findIndex((row) => row.includes("600002.SH:BUY"));
    assert.ok(sellIdx >= 0, `expected SELL A, got ${actions.join(",")}`);
    assert.ok(buyBIdx >= 0, `expected BUY B, got ${actions.join(",")}`);
    assert.ok(sellIdx < buyBIdx);
    assert.equal(result.trades_preview[sellIdx].date, result.trades_preview[buyBIdx].date);
  });

  it("requires at least two symbols", () => {
    assert.throws(() => runPortfolioBacktest(["600001.SH"], "2024-01-01", "2024-02-01"), /two symbols/);
  });

  it("counts rejected orders instead of silently dropping them", () => {
    const a = "600001.SH";
    const b = "600002.SH";
    const barsA = makeBars(40, 10);
    const barsB = makeBars(40, 10);
    // Gap the fill session above the signal close so bar_cross cannot match.
    for (const bars of [barsA, barsB]) {
      const fill = bars[30];
      fill.open = Number((bars[29].close * 1.04).toFixed(4));
      fill.low = Number((bars[29].close * 1.03).toFixed(4));
      fill.high = Number((bars[29].close * 1.05).toFixed(4));
      fill.close = Number((bars[29].close * 1.045).toFixed(4));
    }
    const result = runPortfolioBacktest([a, b], barsA[0].date, barsA.at(-1).date, "multi_factor", {
      barsBySymbol: { [a]: barsA, [b]: barsB },
      sources: { [a]: "unit", [b]: "unit" },
      fillMatching: "bar_cross",
      initialCash: 10000,
      signalResolver: (_strategy, _bars, _source, _state, options) => (
        options.endIndex === 29 ? { action: "BUY" } : { action: "HOLD" }
      )
    });
    assert.equal(result.trade_count, 0);
    assert.equal(result.execution.fill_ttl_sessions, 1);
    assert.equal(result.dropped_orders, 2, "both uncrossed buys must be reported, not vanish");
    assert.equal(result.execution.blocked_by_stage.match, 2);
    assert.equal(result.dropped_orders_preview[0].reject_reason, "limit_not_crossed");
    assert.deepEqual(result.execution.pending_signal_at_end, []);
  });

  it("gives the last open slot to the strongest signal, not the first symbol", () => {
    const a = "600001.SH";
    const b = "600002.SH";
    const barsA = makeBars(40, 10);
    const barsB = makeBars(40, 10);
    const result = runPortfolioBacktest([a, b], barsA[0].date, barsA.at(-1).date, "multi_factor", {
      barsBySymbol: { [a]: barsA, [b]: barsB },
      sources: { [a]: "unit", [b]: "unit" },
      fillMatching: "open_slip",
      initialCash: 10000,
      maxOpenPositions: 1,
      signalResolver: (_strategy, bars, _source, _state, options) => {
        if (options.endIndex !== 29) return { action: "HOLD" };
        return bars === barsB
          ? { action: "BUY", confidence: { score: 90 } }
          : { action: "BUY", confidence: { score: 10 } };
      }
    });
    assert.ok(result.positions[b], "the higher-confidence name takes the slot");
    assert.equal(result.positions[a], undefined);
    const skippedA = result.skipped_max_positions_preview.find((row) => row.symbol === a);
    assert.equal(skippedA.rank, 10);
  });

  it("re-checks max_open_positions at fill time", () => {
    const a = "600001.SH";
    const b = "600002.SH";
    const barsA = makeBars(40, 10);
    const barsB = makeBars(40, 10);
    const result = runPortfolioBacktest([a, b], barsA[0].date, barsA.at(-1).date, "multi_factor", {
      barsBySymbol: { [a]: barsA, [b]: barsB },
      sources: { [a]: "unit", [b]: "unit" },
      fillMatching: "open_slip",
      initialCash: 10000,
      maxOpenPositions: 1,
      signalResolver: (_strategy, _bars, _source, _state, options) => (
        options.endIndex === 29 ? { action: "BUY" } : { action: "HOLD" }
      )
    });
    const reasons = new Set(result.skipped_max_positions_preview.map((r) => r.reason));
    assert.ok(reasons.has("max_open_positions"), "signal-day gate still reports");
    assert.equal(result.positions[a] ? 1 : 0, 1);
    assert.equal(result.positions[b], undefined);
  });
});
