const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { rollingIcProfile } = require("./rolling_ic");

function syntheticBars(n) {
  return Array.from({ length: n }, (_, i) => ({
    date: `2025-02-${String((i % 28) + 1).padStart(2, "0")}`,
    close: 10 + Math.sin(i / 5) * 0.5 + i * 0.02,
    volume: 1000000
  }));
}

describe("rollingIcProfile multi-window", () => {
  it("returns by_window for default windows", () => {
    const bars = syntheticBars(120);
    const factors = bars.map((_, i) => (i < 25 ? null : Math.sin(i / 4) * 0.01));
    const out = rollingIcProfile(bars, factors, { forward_horizon: 5 });
    assert.equal(out.usable, true);
    assert.ok(Array.isArray(out.windows));
    assert.ok(out.by_window);
    assert.ok(out.by_window[20]);
    assert.ok(out.by_window[40]);
    assert.ok(out.by_window[60]);
    assert.equal(typeof out.by_window[20].ic_mean, "number");
    assert.equal(out.series_tail_omitted, true);
  });

  it("supports legacy single window option", () => {
    const bars = syntheticBars(80);
    const factors = bars.map((_, i) => (i < 25 ? null : i * 0.001));
    const out = rollingIcProfile(bars, factors, { window: 20, forward_horizon: 5 });
    assert.equal(out.window, 20);
    assert.deepEqual(out.windows, [20]);
  });
});
