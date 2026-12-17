const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  buildBarDateIndexMap,
  resolveHeadlineBarIndex,
  barIndexFromPublishedAt,
  findNextTradingBarIndex,
  rollingZScoreSeries,
  resolveOneWordLimitClv,
  computeMultimodalComponents
} = require("./multimodal_alpha");

function makeBars(dates) {
  return dates.map((date, i) => ({
    date,
    open: 10 + i * 0.01,
    high: 10.5 + i * 0.01,
    low: 9.5 + i * 0.01,
    close: 10.2 + i * 0.01,
    volume: 1000000 + i * 1000
  }));
}

describe("headline bar mapping", () => {
  const bars = makeBars([
    "2026-05-01",
    "2026-05-02",
    "2026-05-05",
    "2026-05-06",
    "2026-05-07",
    "2026-05-08",
    "2026-05-09",
    "2026-05-12",
    "2026-05-13",
    "2026-05-14",
    "2026-05-15",
    "2026-05-16",
    "2026-05-19",
    "2026-05-20",
    "2026-05-21",
    "2026-05-22",
    "2026-05-23",
    "2026-05-26",
    "2026-05-27",
    "2026-05-28",
    "2026-05-29",
    "2026-05-30"
  ]);
  const dateIndexMap = buildBarDateIndexMap(bars);

  it("maps weekend (Saturday) headline to next trading bar", () => {
    const idx = barIndexFromPublishedAt(bars, "2026-05-03", dateIndexMap);
    assert.notEqual(idx, null);
    assert.equal(bars[idx].date.slice(0, 10), "2026-05-05");
  });

  it("maps non-trading day headline to next trading bar", () => {
    const idx = barIndexFromPublishedAt(bars, "2026-05-03", dateIndexMap);
    assert.notEqual(idx, null);
    assert.equal(bars[idx].date.slice(0, 10), "2026-05-05");
  });

  it("resolveHeadlineBarIndex respects warmup and next-bar mapping", () => {
    const resolved = resolveHeadlineBarIndex(bars, "2026-05-28T16:30:00", dateIndexMap);
    assert.equal(resolved, 20);
    assert.equal(bars[20].date.slice(0, 10), "2026-05-29");
  });

  it("maps post-close headline to next trading bar", () => {
    const idx = barIndexFromPublishedAt(bars, "2026-05-28T16:30:00", dateIndexMap);
    assert.equal(bars[idx].date.slice(0, 10), "2026-05-29");
  });

  it("keeps T-N mock mapping compatible", () => {
    const idx = resolveHeadlineBarIndex(bars, "T-2", dateIndexMap);
    assert.equal(idx, bars.length - 2);
  });

  it("findNextTradingBarIndex returns first bar strictly after iso", () => {
    assert.equal(findNextTradingBarIndex(bars, "2026-05-04"), 2);
  });
});

describe("rollingZScoreSeries", () => {
  it("does not use future values (causal window)", () => {
    const series = Array.from({ length: 80 }, (_, i) => i + 1);
    const zBefore = rollingZScoreSeries(series, 20, 3);
    const mutated = series.slice();
    for (let i = 40; i < mutated.length; i += 1) mutated[i] = 9999;
    const zAfter = rollingZScoreSeries(mutated, 20, 3);
    for (let i = 19; i < 40; i += 1) {
      if (zBefore[i] == null) continue;
      assert.equal(zBefore[i], zAfter[i], `index ${i} should not depend on future bars`);
    }
  });
});

describe("resolveOneWordLimitClv", () => {
  it("assigns bullish CLV on limit-up one-word board", () => {
    const bar = { open: 11, high: 11, low: 11, close: 11 };
    assert.equal(resolveOneWordLimitClv(bar, 10), 1.0);
  });

  it("assigns bearish CLV on limit-down one-word board", () => {
    const bar = { open: 9, high: 9, low: 9, close: 9 };
    assert.equal(resolveOneWordLimitClv(bar, 10), -1.0);
  });
});

describe("computeMultimodalComponents", () => {
  it("returns normalization_mode and arm breakdown fields", () => {
    const bars = makeBars(Array.from({ length: 80 }, (_, i) => `2026-01-${String((i % 28) + 1).padStart(2, "0")}`));
    const technical = bars.map((_, i) => (i >= 24 ? 0.5 + i * 0.001 : null));
    const comp = computeMultimodalComponents(
      bars,
      { headlines: [], normalization: "rolling_zscore" },
      technical
    );
    assert.equal(comp.normalization_mode, "rolling_zscore");
    assert.ok(Array.isArray(comp.fused));
    assert.ok(comp.raw_arms);
    assert.ok(comp.normalized_arms);
  });
});
