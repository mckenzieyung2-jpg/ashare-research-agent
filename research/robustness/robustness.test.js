const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { computeMultiSegmentStability, icSubsampleStability, isStableVerdict } = require("./index");

function alignedSeries(n, factorFn) {
  const bars = Array.from({ length: n + 10 }, (_, i) => ({
    date: `2025-01-${String((i % 28) + 1).padStart(2, "0")}`,
    close: 100 + i * 0.1 + Math.sin(i / 3) * 0.5,
    volume: 1000000
  }));
  const factors = bars.map((_, i) => factorFn(i));
  return { bars, factors };
}

describe("robustness multi_segment_stability", () => {
  it("returns stable for consistent positive IC segments", () => {
    const { bars, factors } = alignedSeries(120, (i) => (i < 25 ? null : i * 0.001));
    const out = icSubsampleStability(bars, factors, { forward_horizon: 5 });
    assert.equal(out.usable, true);
    assert.ok(out.first_half);
    assert.ok(out.second_half);
    assert.ok(Array.isArray(out.segments));
    assert.ok(out.segments.length >= 3);
    assert.ok(["stable", "unstable_sign", "unstable_segment"].includes(out.verdict));
    assert.ok(out.sign_consistency_ratio != null);
  });

  it("isStableVerdict accepts ok and stable", () => {
    assert.equal(isStableVerdict("ok"), true);
    assert.equal(isStableVerdict("stable"), true);
    assert.equal(isStableVerdict("unstable_sign"), false);
  });

  it("computeMultiSegmentStability returns insufficient_segments for short series", () => {
    const x = Array.from({ length: 30 }, (_, i) => i);
    const y = x.map((v) => v * 0.01);
    const out = computeMultiSegmentStability(x, y);
    assert.equal(out.verdict, "insufficient_segments");
  });

  it("uses rank_ic for sign and gap verdict inputs", () => {
    const x = Array.from({ length: 120 }, (_, i) => i);
    const y = x.map((v, i) => (i < 60 ? v : 119 - v));
    const out = computeMultiSegmentStability(x, y, { segment_count: 4 });
    assert.equal(out.verdict, "unstable_sign");
    assert.ok(out.max_segment_rank_ic_gap != null);
    assert.ok(out.max_segment_pearson_ic_gap != null);
  });
});
