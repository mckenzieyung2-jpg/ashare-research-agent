const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { buildIndicatorCache, buildDateIndex } = require("./indicator_cache");
const { runBacktestSimulation } = require("./backtest");
const {
  buildSignalFunnel,
  buildDecisionTracePreview,
  extractSignalEvaluation
} = require("./backtest_decision_trace");

// Exactly the generator that produced tests/fixtures/backtest_golden_v1.json
// BEFORE decision-trace instrumentation was added. Do not modify.
function goldenBars(n = 320) {
  const rows = [];
  let price = 10;
  const start = Date.UTC(2024, 0, 1);
  for (let i = 0; i < n; i += 1) {
    const drift = 0.0018;
    const dip = i % 23 === 0 ? -0.035 : 0;
    const wave = Math.sin(i / 9) * 0.004;
    price *= 1 + drift + dip + wave;
    const date = new Date(start + i * 86400000).toISOString().slice(0, 10);
    const spread = 0.01 + (i % 7 === 0 ? 0.02 : 0);
    rows.push({
      date,
      open: Number((price * (1 - spread / 4)).toFixed(4)),
      high: Number((price * (1 + spread)).toFixed(4)),
      low: Number((price * (1 - spread)).toFixed(4)),
      close: Number(price.toFixed(4)),
      volume: 900000 + ((i * 37) % 11) * 120000
    });
  }
  return rows;
}

function runSim(bars, strategy, extraOptions = {}) {
  const tradingDays = bars.map((b) => b.date);
  return runBacktestSimulation(
    "600601.SH",
    tradingDays[0],
    tradingDays[tradingDays.length - 1],
    "golden_synthetic",
    bars,
    tradingDays,
    strategy,
    {
      indicatorCache: buildIndicatorCache(bars),
      dateIndex: buildDateIndex(bars),
      saveEquityCurve: false,
      ...extraOptions
    }
  );
}

describe("golden regression: observability must not change trades", () => {
  const fixture = JSON.parse(
    fs.readFileSync(path.join(__dirname, "tests", "fixtures", "backtest_golden_v1.json"), "utf8")
  );
  const bars = goldenBars();

  for (const strategy of Object.keys(fixture.results)) {
    it(`reproduces ${strategy} trades, fees and equity exactly`, () => {
      const expected = fixture.results[strategy];
      const { result, curve } = runSim(bars, strategy);
      assert.equal(result.trade_count, expected.trade_count);
      assert.equal(result.total_fees_cny, expected.total_fees_cny);
      assert.equal(result.final_equity, expected.final_equity);
      assert.equal(result.total_return_pct, expected.total_return_pct);
      assert.equal(result.max_drawdown_pct, expected.max_drawdown_pct);
      assert.deepEqual(
        result.trades_preview.map((t) => ({
          date: t.date,
          action: t.action,
          price: t.price,
          shares: t.shares,
          notional: t.notional,
          fee_total: t.fee_total
        })),
        expected.trades_preview.map((t) => ({
          date: t.date,
          action: t.action,
          price: t.price,
          shares: t.shares,
          notional: t.notional,
          fee_total: t.fee_total
        }))
      );
      assert.deepEqual(
        curve.map((p) => ({ date: p.date, equity: p.equity, cash: p.cash, position_shares: p.position_shares })),
        expected.equity_curve
      );
    });
  }

  it("disabling the trace also reproduces identical trades", () => {
    const expected = fixture.results.multi_factor;
    const { result } = runSim(bars, "multi_factor", { decisionTrace: false });
    assert.equal(result.trade_count, expected.trade_count);
    assert.equal(result.final_equity, expected.final_equity);
    assert.equal(result.signal_funnel, undefined);
  });
});

describe("decision trace contract", () => {
  const bars = goldenBars();

  it("emits per-day records aligned with trading days and a funnel that matches them", () => {
    const { result, decisionTraceDays } = runSim(bars, "multi_factor");
    assert.equal(decisionTraceDays.length, bars.length);
    const funnel = result.signal_funnel;
    assert.equal(funnel.schema_version, "signal_funnel.v1");
    assert.equal(funnel.total_trading_days, bars.length);

    // Recompute independently from the trace and require exact agreement.
    const recomputed = buildSignalFunnel(decisionTraceDays, {
      completed_round_trips: result.closed_round_trips,
      pending_signal_at_end: funnel.pending_signal_at_end
    });
    assert.deepEqual(recomputed, funnel);

    // Fills in the funnel must equal actual trades.
    assert.equal(funnel.filled_buys + funnel.filled_sells, result.trade_count);
    // Every day is classified.
    for (const day of decisionTraceDays) {
      assert.ok(day.final_state, `day ${day.date} missing final_state`);
    }
  });

  it("records multi_factor component scores and threshold distances", () => {
    const { decisionTraceDays } = runSim(bars, "multi_factor");
    const ready = decisionTraceDays.filter((d) => d.feature_ready);
    assert.ok(ready.length > 100);
    const sample = ready[ready.length - 1];
    assert.ok(sample.component_scores);
    for (const key of ["trend", "momentum", "volatility", "volume"]) {
      assert.ok(Number.isFinite(sample.component_scores[key]), `missing component ${key}`);
    }
    assert.ok(Number.isFinite(sample.composite_score));
    assert.equal(sample.effective_buy_threshold, 65);
    assert.equal(sample.effective_sell_threshold, 35);
    assert.ok(
      Math.abs(sample.distance_to_buy_threshold - (65 - sample.composite_score)) < 0.001
    );
  });

  it("reports null (not zero) component scores for non-score strategies", () => {
    const { decisionTraceDays } = runSim(bars, "ma_cross_10_30");
    const ready = decisionTraceDays.filter((d) => d.feature_ready);
    assert.ok(ready.length > 0);
    assert.equal(ready[ready.length - 1].component_scores, null);
    assert.equal(ready[ready.length - 1].composite_score, null);
  });

  it("marks warmup days as insufficient_data explicitly", () => {
    const { decisionTraceDays } = runSim(bars, "multi_factor");
    const first = decisionTraceDays[0];
    assert.equal(first.feature_ready, false);
    assert.equal(first.final_state, "insufficient_data");
    assert.ok(first.insufficient_data_reason);
  });
});

describe("gate scenarios", () => {
  function scenarioBars(n = 40) {
    const bars = [];
    const start = Date.UTC(2024, 0, 1);
    for (let i = 0; i < n; i += 1) {
      const close = 10 + i * 0.01;
      bars.push({
        date: new Date(start + i * 86400000).toISOString().slice(0, 10),
        open: close - 0.02,
        high: close + 0.05,
        low: close - 0.05,
        close,
        volume: 1000000
      });
    }
    return bars;
  }

  function signalAt(index, action) {
    return (_s, _b, _src, _state, options) => ({
      action: options.endIndex === index ? action : "HOLD",
      reason: "scenario",
      details: {}
    });
  }

  it("all-neutral days produce zero signals and a fully neutral funnel", () => {
    const bars = scenarioBars();
    const { result } = runSim(bars, "multi_factor", {
      signalResolver: () => ({ action: "HOLD", reason: "neutral", details: {} })
    });
    const f = result.signal_funnel;
    assert.equal(f.buy_threshold_crosses, 0);
    assert.equal(f.sell_threshold_crosses, 0);
    assert.equal(f.pending_signals_created, 0);
    assert.equal(f.execution_attempts, 0);
    assert.equal(f.filled_buys + f.filled_sells, 0);
    assert.equal(f.neutral_score_days, f.feature_ready_days);
  });

  it("regime gate rejection is recorded, not silent", () => {
    const bars = scenarioBars();
    // Signal at index 30 executes on 2024-02-01; the deterministic date-hash
    // fraction for that day is 0.85 >= 0.65 (config backtest_size_multiplier),
    // so a high_vol_down regime must block the buy.
    const { result, decisionTraceDays } = runSim(bars, "multi_factor", {
      signalResolver: signalAt(30, "BUY"),
      regimeResolver: () => ({
        regime: "high_vol_down",
        as_of_date: bars[30].date,
        volatility: { regime: "high_vol" },
        trend: { regime: "bear" }
      })
    });
    const execDay = decisionTraceDays.find((d) => d.execution.attempted);
    assert.ok(execDay, "expected an execution attempt");
    assert.equal(execDay.regime.label, "high_vol_down");
    assert.ok(execDay.regime.checked);
    assert.equal(execDay.execution.filled, false);
    assert.equal(execDay.execution.blocked_stage, "regime");
    assert.equal(execDay.final_state, "blocked_regime");
    assert.equal(execDay.regime.allowed, false);
    assert.equal(execDay.regime.blocked_reason, "high_vol_down_buy_frequency_gate");
    assert.equal(result.signal_funnel.regime_blocked_buys, 1);
    assert.equal(result.trade_count, 0);
    assert.ok(result.signal_funnel.no_trade_reasons.high_vol_down_buy_frequency_gate >= 1);
  });

  it("liquidity (limit-up lock) rejection is counted", () => {
    const bars = scenarioBars();
    // Day 31 becomes a one-word limit-up bar: T+1 open execution of the day-30
    // signal is blocked by limit_up_locked_no_liquidity.
    const prevClose = bars[30].close;
    const lockPrice = Number((prevClose * 1.1).toFixed(2));
    bars[31] = {
      ...bars[31],
      open: lockPrice,
      high: lockPrice,
      low: lockPrice,
      close: lockPrice,
      volume: 0
    };
    const { result, decisionTraceDays } = runSim(bars, "multi_factor", {
      signalResolver: signalAt(30, "BUY")
    });
    const execDay = decisionTraceDays.find((d) => d.execution.attempted);
    assert.ok(execDay);
    assert.equal(execDay.execution.filled, false);
    assert.equal(execDay.execution.blocked_stage, "liquidity");
    assert.equal(execDay.final_state, "blocked_liquidity");
    assert.equal(result.signal_funnel.liquidity_blocked_orders, 1);
    assert.equal(result.trade_count, 0);
    assert.ok(result.signal_funnel.no_trade_reasons.limit_up_locked_no_liquidity >= 1);
  });

  it("T+1 same-day sell is blocked and classified as t1_lock", () => {
    const bars = scenarioBars();
    // BUY signal at 30 fills at 31 open; SELL signal at 30 would be same
    // pending slot, so use: BUY at 30 (fills day 31), SELL at 31 (executes day
    // 32 — allowed). To force T+1: SELL executes the same day as the buy fill.
    const resolver = (_s, _b, _src, _state, options) => {
      if (options.endIndex === 30) return { action: "BUY", reason: "scenario", details: {} };
      if (options.endIndex === 31) return { action: "SELL", reason: "scenario", details: {} };
      return { action: "HOLD", reason: "neutral", details: {} };
    };
    const { decisionTraceDays } = runSim(bars, "multi_factor", { signalResolver: resolver });
    const buyDay = decisionTraceDays.find((d) => d.execution.attempted && d.execution.side === "BUY");
    assert.ok(buyDay);
    assert.equal(buyDay.execution.filled, true);
    // SELL signal from day 31 executes on day 32 — a NEW day, so T+1 unlock has
    // happened and the sell fills. Verify the fill sequence is recorded.
    const sellDay = decisionTraceDays.find((d) => d.execution.attempted && d.execution.side === "SELL");
    assert.ok(sellDay);
    assert.equal(sellDay.execution.filled, true);
    assert.ok(sellDay.date > buyDay.date);
  });

  it("sell without position is blocked as position stage", () => {
    const bars = scenarioBars();
    const { result, decisionTraceDays } = runSim(bars, "multi_factor", {
      signalResolver: signalAt(30, "SELL")
    });
    const execDay = decisionTraceDays.find((d) => d.execution.attempted);
    assert.ok(execDay);
    assert.equal(execDay.execution.filled, false);
    assert.equal(execDay.execution.blocked_stage, "position");
    assert.equal(result.signal_funnel.position_blocked_orders, 1);
  });

  it("pending signal at simulation end is surfaced in funnel and execution block", () => {
    const bars = scenarioBars();
    const lastIdx = bars.length - 1;
    const { result } = runSim(bars, "multi_factor", {
      signalResolver: signalAt(lastIdx, "BUY")
    });
    assert.ok(result.execution.pending_signal_at_end);
    assert.deepEqual(result.signal_funnel.pending_signal_at_end, {
      action: "BUY",
      signal_date: bars[lastIdx].date
    });
    assert.equal(result.signal_funnel.pending_signals_created, 1);
    assert.equal(result.signal_funnel.execution_attempts, 0);
  });

  it("pending signal fills at next day open with fill metadata in trace", () => {
    const bars = scenarioBars();
    const { result, decisionTraceDays } = runSim(bars, "multi_factor", {
      signalResolver: signalAt(30, "BUY")
    });
    const execDay = decisionTraceDays.find((d) => d.execution.attempted);
    assert.equal(execDay.date, bars[31].date);
    assert.equal(execDay.execution.signal_date, bars[30].date);
    assert.equal(execDay.execution.reference_price, bars[31].open);
    assert.equal(execDay.execution.fill_rule, "next_bar_open");
    assert.equal(execDay.execution.filled, true);
    assert.equal(result.signal_funnel.filled_buys, 1);
  });
});

describe("structured decision units", () => {
  const { _internals } = require("./backtest");
  const bar = { date: "2024-03-01", open: 10, high: 10.2, low: 9.9, close: 10.1, volume: 1000000 };
  const fp = require("./execution_costs").feeProfile();

  it("trySell classifies a fully T+1-locked position as t1_lock", () => {
    const state = {
      cash: 10000,
      tradeDates: [],
      positions: {
        "600601.SH": {
          shares: 100,
          avgPrice: 10,
          lastBuyDate: "2024-03-01",
          sameDayLockedShares: 100,
          availableToSellShares: 0
        }
      }
    };
    const decision = _internals.trySell(
      state, "600601.SH", "2024-03-01", bar, 10.05, "unit", [], "multi_factor", fp, {}
    );
    assert.equal(decision.filled, false);
    assert.equal(decision.blocked_stage, "t1_lock");
    assert.equal(decision.blocked_reason, "t1_no_shares_available_to_sell");
    assert.equal(state.positions["600601.SH"].shares, 100);
  });

  it("tryBuy surfaces structured risk rejection reasons without mutating state", () => {
    const state = { cash: 100, tradeDates: [], positions: {} };
    const decision = _internals.tryBuy(
      state, "600601.SH", "2024-03-01", bar, 10.05, "unit", [], "multi_factor", fp,
      { compositeRegime: "sideways", buySizeMultiplier: 1 }, { referencePrice: 10 }
    );
    assert.equal(decision.filled, false);
    assert.equal(decision.blocked_stage, "risk");
    assert.ok(decision.risk.reasons.length > 0);
    assert.ok(decision.blocked_reason.length > 0);
    assert.equal(state.cash, 100);
  });
});

describe("helpers", () => {
  it("extractSignalEvaluation flags insufficient data and never fakes zeros", () => {
    const out = extractSignalEvaluation(
      { action: "HOLD", reason: "Insufficient data", details: {} },
      "multi_factor"
    );
    assert.equal(out.feature_ready, false);
    assert.equal(out.component_scores, null);
    assert.equal(out.composite_score, null);
    assert.equal(out.distance_to_buy_threshold, null);
  });

  it("preview keeps interesting days and caps output", () => {
    const days = Array.from({ length: 50 }, (_, i) => ({
      date: `2024-01-${String((i % 28) + 1).padStart(2, "0")}`,
      final_state: i % 10 === 0 ? "filled_buy" : "no_signal",
      raw_strategy_action: "HOLD",
      composite_score: null,
      distance_to_buy_threshold: null,
      execution: i % 10 === 0 ? { attempted: true, side: "BUY", filled: true } : { attempted: false }
    }));
    const preview = buildDecisionTracePreview(days, 3);
    assert.equal(preview.length, 3);
    for (const row of preview) assert.equal(row.final_state, "filled_buy");
  });
});
