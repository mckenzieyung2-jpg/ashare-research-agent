const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { computeRelativeAlpha, closeOnOrBefore } = require("./relative_alpha");

function isoDate(offset) {
  const d = new Date(Date.UTC(2026, 0, 1));
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

/** Flat until `flatUntil`, then a straight line to `endClose` on the last bar. */
function rampSeries(count, startClose, endClose, flatUntil) {
  const bars = [];
  const rampLength = count - 1 - flatUntil;
  for (let i = 0; i < count; i += 1) {
    const close =
      i <= flatUntil ? startClose : startClose + ((endClose - startClose) * (i - flatUntil)) / rampLength;
    bars.push({ date: isoDate(i), open: close, high: close, low: close, close });
  }
  return bars;
}

// 61 bars: index 40 is exactly 20 trading days before the last bar.
const STOCK = rampSeries(61, 100, 110, 40);
const BENCHMARK = rampSeries(61, 200, 208, 40);

describe("relative_alpha", () => {
  it("computes excess as stock return minus benchmark return over the same window", () => {
    const result = computeRelativeAlpha(STOCK, BENCHMARK, { benchmark_symbol: "000300.SH" });
    assert.equal(result.available, true);
    assert.equal(result.stock_return_20d, 10);
    assert.equal(result.benchmark_return_20d, 4);
    assert.equal(result.excess_return_20d, 6);
    assert.equal(result.benchmark_symbol, "000300.SH");
    assert.equal(result.as_of_date, isoDate(60));
  });

  it("relative strength compounds the ratio rather than subtracting", () => {
    const result = computeRelativeAlpha(STOCK, BENCHMARK, {});
    assert.equal(result.relative_strength_20d, Number(((1.1 / 1.04 - 1) * 100).toFixed(4)));
    assert.notEqual(result.relative_strength_20d, result.excess_return_20d);
  });

  it("marks only the horizons the benchmark cannot cover", () => {
    const shortBenchmark = BENCHMARK.slice(-25);
    const result = computeRelativeAlpha(STOCK, shortBenchmark, {});
    assert.equal(result.available, true);
    assert.equal(typeof result.excess_return_5d, "number");
    assert.equal(typeof result.excess_return_20d, "number");
    assert.equal(result.excess_return_60d, null);
    assert.deepEqual(
      result.alignment.unavailable_horizons.map((row) => row.horizon),
      [60]
    );
  });

  it("tolerates a suspended stock by using the last index close at or before each date", () => {
    const suspended = STOCK.filter((_, i) => i < 50 || i > 52);
    const result = computeRelativeAlpha(suspended, BENCHMARK, {});
    assert.equal(result.available, true);
    assert.ok(Number.isFinite(result.excess_return_20d));
  });

  it("refuses to align when the benchmark is stale beyond the lag budget", () => {
    const stale = BENCHMARK.slice(0, 40);
    const result = computeRelativeAlpha(STOCK, stale, {});
    assert.equal(result.available, false);
    assert.equal(result.reason, "benchmark_alignment_lag_too_large");
    assert.equal(result.excess_return_20d, null);
  });

  it("returns explicit reasons for empty inputs", () => {
    assert.equal(computeRelativeAlpha([], BENCHMARK, {}).reason, "no_stock_bars");
    assert.equal(computeRelativeAlpha(STOCK, [], {}).reason, "no_benchmark_bars");
    assert.equal(computeRelativeAlpha(STOCK, [], {}).available, false);
  });

  it("reports beta against the benchmark over aligned daily returns", () => {
    const benchmark = [{ date: isoDate(0), close: 200 }];
    const stock = [{ date: isoDate(0), close: 100 }];
    for (let i = 1; i < 61; i += 1) {
      const dailyReturn = 0.01 * Math.sin(i);
      benchmark.push({ date: isoDate(i), close: benchmark[i - 1].close * (1 + dailyReturn) });
      stock.push({ date: isoDate(i), close: stock[i - 1].close * (1 + 2 * dailyReturn) });
    }
    const result = computeRelativeAlpha(stock, benchmark, {});
    assert.ok(Math.abs(result.beta_60d - 2) < 1e-6, `beta was ${result.beta_60d}`);
  });

  it("closeOnOrBefore never looks into the future", () => {
    const series = [
      { date: "2026-01-02", close: 1 },
      { date: "2026-01-05", close: 2 }
    ];
    assert.equal(closeOnOrBefore(series, "2026-01-04").date, "2026-01-02");
    assert.equal(closeOnOrBefore(series, "2026-01-01"), null);
  });

  it("skips non-positive closes instead of producing infinite returns", () => {
    const broken = STOCK.map((bar, i) => (i === 40 ? { ...bar, close: 0 } : bar));
    const result = computeRelativeAlpha(broken, BENCHMARK, {});
    assert.ok(Number.isFinite(result.excess_return_20d));
  });
});
