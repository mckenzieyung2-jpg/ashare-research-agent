const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { computeDailyPnl, summarizeDailyPnl } = require("./daily_pnl");
const { runBacktestSimulation } = require("./backtest");
const { buildIndicatorCache, buildDateIndex } = require("./indicator_cache");
const { feeProfile, applyExecutionPrice, calcCosts } = require("./execution_costs");

describe("daily_pnl", () => {
  it("no-trade day is holding only", () => {
    const row = computeDailyPnl({
      date: "2024-03-02",
      startShares: 100,
      close: 10.2,
      preClose: 10,
      fills: []
    });
    assert.equal(row.holding_pnl, 20);
    assert.equal(row.trading_pnl, 0);
    assert.equal(row.commission, 0);
    assert.equal(row.slippage_cny, 0);
    assert.equal(row.net_pnl, 20);
  });

  it("fill day splits holding vs trading and does not double-count slippage", () => {
    const close = 10.5;
    const preClose = 10;
    const ref = 10.2;
    const fp = feeProfile();
    const exec = applyExecutionPrice("BUY", ref, fp, { volume: 2e6, amount: 20e6 });
    const shares = 100;
    const notional = Number((shares * exec.price).toFixed(2));
    const costs = calcCosts("BUY", notional, fp);
    const row = computeDailyPnl({
      date: "2024-03-02",
      startShares: 0,
      close,
      preClose,
      fills: [
        {
          action: "BUY",
          shares,
          price: exec.price,
          fee_total: costs.total,
          reference_price: ref
        }
      ]
    });
    assert.equal(row.holding_pnl, 0);
    assert.equal(row.trading_pnl, Number(((close - exec.price) * shares).toFixed(4)));
    assert.equal(row.commission, Number(costs.total.toFixed(4)));
    assert.equal(row.slippage_cny, Number((Math.abs(exec.price - ref) * shares).toFixed(4)));
    assert.ok(row.slippage_cny > 0);
    assert.equal(row.net_pnl, Number((row.holding_pnl + row.trading_pnl - row.commission).toFixed(2)));
  });

  it("backtest daily net_pnl tracks equity change within one cent", () => {
    const bars = [];
    let price = 10;
    const start = Date.UTC(2024, 0, 1);
    for (let i = 0; i < 80; i += 1) {
      price *= 1.002;
      const date = new Date(start + i * 86400000).toISOString().slice(0, 10);
      bars.push({
        date,
        open: Number((price * 0.999).toFixed(4)),
        high: Number((price * 1.01).toFixed(4)),
        low: Number((price * 0.99).toFixed(4)),
        close: Number(price.toFixed(4)),
        volume: 1_000_000
      });
    }
    const tradingDays = bars.map((b) => b.date);
    const { result, curve } = runBacktestSimulation(
      "600601.SH",
      tradingDays[0],
      tradingDays[tradingDays.length - 1],
      "unit",
      bars,
      tradingDays,
      "multi_factor",
      {
        indicatorCache: buildIndicatorCache(bars),
        dateIndex: buildDateIndex(bars),
        saveEquityCurve: false,
        fillMatching: "open_slip"
      }
    );
    assert.ok(Array.isArray(result.daily_pnl));
    assert.equal(result.daily_pnl.length, curve.length);
    assert.ok(result.daily_pnl_summary);
    assert.equal(result.daily_pnl_summary.days, result.daily_pnl.length);
    const initial = 10000;
    for (let i = 0; i < curve.length; i += 1) {
      const prev = i === 0 ? initial : curve[i - 1].equity;
      const delta = Number((curve[i].equity - prev).toFixed(2));
      const net = result.daily_pnl[i].net_pnl;
      assert.ok(
        Math.abs(delta - net) <= 0.02,
        `day ${curve[i].date} equity delta ${delta} vs net_pnl ${net}`
      );
    }
  });
});

describe("daily_pnl summary", () => {
  it("sums rows", () => {
    const summary = summarizeDailyPnl([
      { holding_pnl: 1, trading_pnl: 2, commission: 0.5, slippage_cny: 0.1, net_pnl: 2.5 },
      { holding_pnl: 3, trading_pnl: -1, commission: 0.5, slippage_cny: 0.2, net_pnl: 1.5 }
    ]);
    assert.equal(summary.holding_pnl, 4);
    assert.equal(summary.trading_pnl, 1);
    assert.equal(summary.commission, 1);
    assert.equal(summary.slippage_cny, 0.3);
    assert.equal(summary.net_pnl, 4);
    assert.equal(summary.days, 2);
  });
});
