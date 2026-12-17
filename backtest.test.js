const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildIndicatorCache, buildDateIndex } = require("./indicator_cache");
const { runBacktestSimulation, compareStrategiesFast } = require("./backtest");

function mockBars(n = 120) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const d = new Date(Date.UTC(2024, 0, 2 + i));
    const date = d.toISOString().slice(0, 10);
    const close = 10 + i * 0.05 + Math.sin(i / 5) * 0.2;
    out.push({
      date,
      open: close - 0.05,
      high: close + 0.1,
      low: close - 0.1,
      close,
      volume: 1000000 + i * 500
    });
  }
  return out;
}

describe("backtest performance path", () => {
  it("buildIndicatorCache precomputes aligned series", () => {
    const bars = mockBars(90);
    const cache = buildIndicatorCache(bars);
    assert.equal(cache.length, bars.length);
    assert.equal(cache.closes.length, bars.length);
    assert.equal(cache.ema20.length, bars.length);
    assert.ok(Number.isFinite(cache.rsi[cache.rsi.length - 1]));
  });

  it("runBacktestSimulation uses index lookup not daily filter", () => {
    const bars = mockBars(100);
    const tradingDays = bars.slice(30).map((b) => b.date);
    const { result } = runBacktestSimulation(
      "600519.SH",
      tradingDays[0],
      tradingDays[tradingDays.length - 1],
      "mock",
      bars,
      tradingDays,
      "ema_macd_vol",
      { indicatorCache: buildIndicatorCache(bars), dateIndex: buildDateIndex(bars) }
    );
    assert.equal(result.strategy, "ema_macd_vol");
    assert.ok(result.trade_count >= 0);
    assert.equal(result.equity_curve_preview_schema, "equity_curve_preview.v1");
    assert.ok(result.equity_curve_preview.length > 1);
    assert.equal(result.equity_curve_preview[0].date, tradingDays[0]);
    assert.ok(Object.prototype.hasOwnProperty.call(result.equity_curve_preview[0], "drawdown_pct"));
  });

  it("executes a T close signal at the T+1 open", () => {
    const bars = mockBars(36);
    bars[30].open = 11.37;
    bars[30].close = 11.55;
    const tradingDays = bars.slice(29).map((b) => b.date);
    const signalResolver = (_strategy, _bars, _source, _state, options) => ({
      action: options.endIndex === 29 ? "BUY" : "HOLD"
    });

    const { result } = runBacktestSimulation(
      "600519.SH",
      tradingDays[0],
      tradingDays[tradingDays.length - 1],
      "mock",
      bars,
      tradingDays,
      "ema_macd_vol",
      {
        indicatorCache: buildIndicatorCache(bars),
        dateIndex: buildDateIndex(bars),
        signalResolver
      }
    );

    assert.equal(result.trade_count, 1);
    const trade = result.trades_preview[0];
    assert.equal(trade.signal_date, bars[29].date);
    assert.equal(trade.date, bars[30].date);
    assert.equal(trade.reference_price, bars[30].open);
    assert.equal(trade.fill_rule, "next_bar_open");
    assert.notEqual(trade.reference_price, bars[30].close);
    assert.equal(result.execution.fill_rule, "next_bar_open");
  });

  it("uses only the signal-date prefix for regime gating", () => {
    const bars = mockBars(40);
    const tradingDays = bars.slice(29).map((b) => b.date);
    const regimeCalls = [];
    const regimeResolver = (prefix) => {
      regimeCalls.push({ length: prefix.length, asOf: prefix.at(-1)?.date });
      return {
        regime: "trending_up",
        as_of_date: prefix.at(-1)?.date || null,
        volatility: { regime: "normal" },
        trend: { regime: "bull" }
      };
    };
    const signalResolver = (_strategy, _bars, _source, _state, options) => ({
      action: options.endIndex === 29 ? "BUY" : "HOLD"
    });

    const { result } = runBacktestSimulation(
      "600519.SH",
      tradingDays[0],
      tradingDays[tradingDays.length - 1],
      "mock",
      bars,
      tradingDays,
      "ema_macd_vol",
      {
        indicatorCache: buildIndicatorCache(bars),
        dateIndex: buildDateIndex(bars),
        signalResolver,
        regimeResolver
      }
    );

    assert.equal(regimeCalls[0].length, 30);
    assert.equal(regimeCalls[0].asOf, bars[29].date);
    const trade = result.trades_preview[0];
    assert.equal(trade.signal_date, bars[29].date);
    assert.equal(trade.regime_as_of_date, bars[29].date);
    assert.equal(trade.regime_at_signal, "trending_up");
    assert.equal(result.regime.calculation_mode, "causal_prefix");
    assert.equal(result.regime.execution_regime_timing, "signal_bar_close");
  });

  it("attributes closed FIFO lots to the entry signal regime", () => {
    const bars = mockBars(36);
    const tradingDays = bars.slice(29).map((bar) => bar.date);
    const signalResolver = (_strategy, _bars, _source, _state, options) => ({
      action: options.endIndex === 29 ? "BUY" : options.endIndex === 31 ? "SELL" : "HOLD"
    });
    const regimeResolver = (prefix) => ({
      regime: prefix.length <= 30 ? "trending_up" : "sideways",
      as_of_date: prefix.at(-1)?.date,
      volatility: { regime: "normal" },
      trend: { regime: "bull" }
    });
    const { result } = runBacktestSimulation(
      "600519.SH",
      tradingDays[0],
      tradingDays[tradingDays.length - 1],
      "mock",
      bars,
      tradingDays,
      "ema_macd_vol",
      {
        indicatorCache: buildIndicatorCache(bars),
        dateIndex: buildDateIndex(bars),
        signalResolver,
        regimeResolver
      }
    );

    assert.equal(result.closed_round_trips, 1);
    assert.equal(result.trade_regime_summary.schema, "backtest.trade_regime_summary.v1");
    assert.equal(result.trade_regime_summary.buckets[0].regime, "trending_up");
    assert.equal(result.trade_regime_summary.buckets[0].closed_round_trips, 1);
    assert.equal(result.trade_regime_summary.open_lot_count, 0);
    assert.equal(result.trades_preview.at(-1).regime_at_signal, "sideways");
  });

  it("compareStrategiesFast marks shared load", () => {
    const bars = mockBars(120);
    const start = bars[20].date;
    const end = bars[bars.length - 1].date;
    const dp = require("./data_provider");
    const original = dp.resolveSymbolBarsForRange;
    dp.resolveSymbolBarsForRange = () => ({ source: "mock", bars });
    delete require.cache[require.resolve("./backtest")];
    const { compareStrategiesFast: compareFast } = require("./backtest");
    try {
      const out = compareFast("600519.SH", start, end, ["ema_macd_vol", "ma_cross_10_30"]);
      assert.equal(out.bars_loaded_once, true);
      assert.equal(out.indicator_cache_built, true);
      assert.equal(out.metrics.length, 2);
      assert.ok(out.winner_strategy);
    } finally {
      dp.resolveSymbolBarsForRange = original;
      delete require.cache[require.resolve("./backtest")];
    }
  });
});

describe("backtest loop grep contract", () => {
  it("main simulation loop has no allBars.filter", () => {
    const fs = require("fs");
    const path = require("path");
    const src = fs.readFileSync(path.join(__dirname, "backtest.js"), "utf8");
    const simStart = src.indexOf("function runBacktestSimulation");
    const simEnd = src.indexOf("function runBacktest(");
    const loopBody = src.slice(simStart, simEnd);
    assert.doesNotMatch(loopBody, /allBars\.filter\(\(b\) => b\.date <= day\)/);
  });
});
