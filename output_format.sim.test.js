const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { compactBacktestResult, compactCompareResult, compactCompareBasketResult } = require("./output_format");
const { buildCliArgs } = require("./openclaw_wrapper");

describe("compact simulation reports", () => {
  it("drops equity curves from a backtest payload", () => {
    const compact = compactBacktestResult({
      strategy: "ema_macd_vol", total_return_pct: 11.9,
      equity_curve_preview: Array.from({ length: 268 }, (_, i) => ({ date: "2026-01-01", equity: i })),
      decision_trace_preview: [{ date: "2026-01-01" }], signal_funnel: { blocked: 24 },
      walk_forward: { enabled: true, segments: [{ test_return_pct: 1 }], summary: { segment_count: 1 } },
      trades_preview: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]
    });
    assert.equal(compact.equity_curve_preview, undefined);
    assert.equal(compact.decision_trace_preview, undefined);
    assert.equal(compact.signal_funnel, undefined);
    assert.equal(compact.equity_curve_points, 268);
    assert.equal(compact.trades_preview.length, 3);
    assert.equal(compact.walk_forward.segments, undefined);
    assert.equal(compact.walk_forward.summary.segment_count, 1);
  });

  it("keeps compare scoreboard and omits per-strategy metrics", () => {
    const compact = compactCompareResult({ symbol: "600353.SH", winner_strategy: "multi_factor",
      baseline_vs_new: [{ strategy: "multi_factor", total_return_pct: 14.8 }],
      metrics: [{ strategy: "multi_factor", equity_curve_preview: [{ equity: 1 }] }] });
    assert.equal(compact.metrics, undefined);
    assert.equal(compact.winner_strategy, "multi_factor");
    assert.equal(compact.baseline_vs_new[0].total_return_pct, 14.8);
    assert.ok(JSON.stringify(compact).length < 2000);
  });

  it("strips compare-basket by_symbol runs", () => {
    const compact = compactCompareBasketResult({ winner_strategy: "ema_macd_vol", strategies: [{
      strategy: "ema_macd_vol", basket_avg_return_pct: 1, basket_avg_max_drawdown_pct: 2,
      basket_total_trades: 3, by_symbol: [{ equity_curve_preview: [1, 2, 3] }]
    }] });
    assert.equal(compact.strategies[0].by_symbol, undefined);
    assert.equal(compact.strategies[0].basket_total_trades, 3);
  });
});

describe("wrapper sim output_mode", () => {
  it("defaults compare and backtest to compact", () => {
    assert.deepEqual(buildCliArgs("compare", { symbol: "600353.SH", start_date: "2025-07-29", end_date: "2026-09-02" }),
      ["compare", "600353.SH", "2025-07-29", "2026-09-02", "output_mode=compact"]);
    const backtest = buildCliArgs("backtest", { symbol: "600353.SH", start_date: "2025-07-29", end_date: "2026-09-02" });
    assert.equal(backtest[0], "backtest");
    assert.equal(backtest.at(-1), "output_mode=compact");
  });
});
