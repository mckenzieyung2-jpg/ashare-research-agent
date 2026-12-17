const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const regimeDetection = require("./regime_detection");
const {
  buildRegimeProbSeries,
  buildRegimeProbSeriesLegacy,
  createRegimeFeatureCache
} = require("./ml_feature_builder");

function deterministicBars(length) {
  let price = 10;
  return Array.from({ length }, (_, index) => {
    price *=
      1 +
      0.0004 +
      Math.sin(index / 17) * 0.006 +
      Math.cos(index / 43) * 0.003;
    return {
      date: new Date(Date.UTC(2020, 0, 1 + index)).toISOString().slice(0, 10),
      open: price * 0.998,
      high: price * 1.01,
      low: price * 0.99,
      close: price,
      volume: 1_000_000 + index * 1000,
      amount: price * (1_000_000 + index * 1000)
    };
  });
}

test("optimized regime series is bit-for-bit equal to the legacy prefix implementation", () => {
  const bars = deterministicBars(1000);
  assert.deepEqual(
    buildRegimeProbSeries(bars, 60),
    buildRegimeProbSeriesLegacy(bars, 60)
  );
});

test("regime probability golden fixture remains unchanged", () => {
  const fixture = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "fixtures", "regime_prob_series_golden_v1.json"),
      "utf8"
    )
  );
  const bars = deterministicBars(300);
  const series = buildRegimeProbSeries(bars, fixture.min_bars);
  const actual = fixture.points.map((point) => ({
    index: point.index,
    date: bars[point.index].date,
    bull_prob: series.bull_prob[point.index],
    sideways_prob: series.sideways_prob[point.index],
    high_vol_prob: series.high_vol_prob[point.index]
  }));
  assert.deepEqual(actual, fixture.points);
});

test("shared cache computes one regime series for repeated feature schemas", () => {
  const bars = deterministicBars(300);
  const cache = createRegimeFeatureCache();
  const original = regimeDetection.summarizeRegimeSeries;
  let calls = 0;
  regimeDetection.summarizeRegimeSeries = (...args) => {
    calls += 1;
    return original(...args);
  };
  try {
    const first = buildRegimeProbSeries(bars, 60, cache);
    const second = buildRegimeProbSeries(bars, 60, cache);
    assert.strictEqual(second, first);
    assert.equal(calls, 1);
  } finally {
    regimeDetection.summarizeRegimeSeries = original;
  }
});
