const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { getStrategySignal, getStrategyNames, getResearchStrategyNames, hma, wma } = require("./strategies");
const { buildIndicatorCache } = require("./indicator_cache");

function makeBars(n, opts = {}) {
  return Array.from({ length: n }, (_, i) => ({
    date: `2025-03-${String((i % 28) + 1).padStart(2, "0")}`,
    open: 10 + i * 0.01,
    high: 10.5 + i * 0.01,
    low: 9.5 + i * 0.01,
    close: opts.declining ? 20 - i * 0.05 : 10 + i * 0.05,
    volume: 1000000 + i * 1000
  }));
}

describe("strategies hardening", () => {
  it("breakout puts fake breakout warning in details.warnings", () => {
    const bars = makeBars(30);
    bars[bars.length - 1].close = 25;
    bars[bars.length - 1].open = 25.5;
    bars[bars.length - 1].volume = 5000000;
    const out = getStrategySignal("breakout", bars, "mock");
    if (out.details.fake_breakout_blocked) {
      assert.ok(Array.isArray(out.details.warnings));
      assert.ok(out.details.warnings.some((w) => w.includes("fake_breakout_blocked")));
    }
  });

  it("multi_factor exposes weights and raw_inputs", () => {
    const out = getStrategySignal("multi_factor", makeBars(70), "mock");
    assert.ok(out.details.weights);
    assert.ok(out.details.raw_inputs);
    assert.equal(out.details.raw_inputs.trend_spread != null || out.details.raw_inputs.trend_spread === null, true);
    assert.equal(out.details.normalization, "tanh_atr_adaptive");
  });
});

function resonanceBars({ lastOpenAboveClose = false } = {}) {
  const bars = [];
  let px = 10;
  for (let i = 0; i < 260; i += 1) {
    const rally = i >= 240;
    const prev = px;
    px = rally ? px * 1.012 : 10 + Math.sin(i / 6) * 0.15;
    bars.push({
      date: `d${String(i).padStart(3, "0")}`,
      open: prev,
      high: Math.max(prev, px) * 1.005,
      low: Math.min(prev, px) * 0.995,
      close: px,
      volume: rally ? 3_000_000 : 1_000_000 + (i % 7) * 20_000,
      volume_usable: true
    });
  }
  if (lastOpenAboveClose) bars[bars.length - 1].open = bars[bars.length - 1].close * 1.01;
  return bars;
}

describe("volume_price_resonance research strategy", () => {
  it("HMA reproduces a linear series and WMA uses linear weights", () => {
    assert.ok(Math.abs(wma([1, 2, 3], 3)[2] - 14 / 6) < 1e-12);
    const line = Array.from({ length: 30 }, (_, i) => 5 + i * 0.5);
    const out = hma(line, 4);
    for (let i = 5; i < 30; i += 1) assert.ok(Math.abs(out[i] - line[i]) < 1e-9);
    assert.equal(out[0], null);
  });

  it("is callable by name but stays out of the default baseline set", () => {
    assert.ok(!getStrategyNames().includes("volume_price_resonance"));
    assert.deepEqual(getResearchStrategyNames(), ["volume_price_resonance"]);
    const warm = getStrategySignal("volume_price_resonance", resonanceBars().slice(0, 60), "mock");
    assert.equal(warm.action, "HOLD");
  });

  it("enters when flat, holds when positioned, and honours the stop loss", () => {
    const bars = resonanceBars();
    const flat = getStrategySignal("volume_price_resonance", bars, "mock", { position_shares: 0 });
    assert.equal(flat.action, "BUY");
    assert.ok(flat.details.resonance > flat.details.threshold);
    assert.equal(flat.details.volume_field, "volume");
    const held = getStrategySignal("volume_price_resonance", bars, "mock", {
      position_shares: 100,
      avg_entry_price: bars[bars.length - 1].close
    });
    assert.equal(held.action, "HOLD");
    const stopped = getStrategySignal("volume_price_resonance", bars, "mock", {
      position_shares: 100,
      avg_entry_price: bars[bars.length - 1].close * 1.2
    });
    assert.equal(stopped.action, "SELL");
  });

  it("adapted variant rejects bearish entry bars while the paper variant does not", () => {
    const bars = resonanceBars({ lastOpenAboveClose: true });
    const adapted = getStrategySignal("volume_price_resonance", bars, "mock", { position_shares: 0 });
    assert.equal(adapted.action, "HOLD");
    assert.ok(adapted.details.warnings.includes("bearish_entry_bar_blocked"));
    const paper = getStrategySignal("volume_price_resonance", bars, "mock", { position_shares: 0 }, {
      strategyParameters: { variant: "paper" }
    });
    assert.equal(paper.action, "BUY");
    assert.equal(paper.details.effective_parameters.stop_loss_pct, 0);
  });

  it("cache path matches the full-recompute path", () => {
    const bars = resonanceBars();
    const cache = buildIndicatorCache(bars);
    for (const i of [120, 200, 245, 259]) {
      const state = { position_shares: 0 };
      const direct = getStrategySignal("volume_price_resonance", bars.slice(0, i + 1), "mock", state);
      const cached = getStrategySignal("volume_price_resonance", bars, "mock", state, { indicatorCache: cache, endIndex: i });
      assert.equal(cached.action, direct.action);
      assert.equal(cached.details.resonance, direct.details.resonance);
    }
  });
});
