const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { regimeStratifiedValidation, compositeToBucket } = require("./regime_stratified_validation");

function syntheticBars(n, drift = 0.001) {
  const bars = [];
  let close = 100;
  for (let i = 0; i < n; i += 1) {
    close *= 1 + drift + (Math.sin(i / 7) * 0.002);
    bars.push({
      date: `2025-01-${String((i % 28) + 1).padStart(2, "0")}`,
      open: close,
      high: close * 1.01,
      low: close * 0.99,
      close,
      volume: 1000000 + i * 100
    });
  }
  return bars;
}

describe("regime_stratified_validation", () => {
  it("maps composite regimes to bucket keys", () => {
    assert.equal(compositeToBucket("trending_up"), "bull");
    assert.equal(compositeToBucket("sideways"), "sideways");
    assert.equal(compositeToBucket("high_vol_down"), "high_vol_down");
  });

  it("returns bucket stats for synthetic series", () => {
    const bars = syntheticBars(120);
    const factors = bars.map((_, i) => (i < 30 ? null : Math.sin(i / 5) * 0.01 + i * 0.0001));
    const out = regimeStratifiedValidation(bars, factors, { forward_horizon: 5, min_samples_per_bucket: 5 });
    assert.equal(out.usable, true);
    assert.ok(out.buckets.bull || out.buckets.sideways || out.buckets.high_vol_down);
    const anyBucket = out.buckets.bull.usable || out.buckets.sideways.usable || out.buckets.high_vol_down.usable;
    assert.equal(anyBucket, true);
  });
});
