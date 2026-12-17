const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  resolveMultiBenchmarkRegime,
  resolveStyleBenchmarks,
  resolveRegimeGateConfig,
  regimeWeight,
  regimeScanHints
} = require("./regime_gate");

function realBenchmark(symbol, style, overrides = {}) {
  return {
    symbol,
    style,
    label: symbol,
    source: "tushare_index_daily",
    unavailable_reason: null,
    bar_count: 250,
    latest_date: "2026-08-28",
    regime: {
      regime: "trending_up",
      bull_prob: 0.7,
      sideways_prob: 0.2,
      high_vol_prob: 0.1,
      ...overrides
    }
  };
}

function unavailableBenchmark(symbol, style, reason = "tushare_token_missing") {
  return {
    symbol,
    style,
    label: symbol,
    source: "unavailable",
    unavailable_reason: reason,
    bar_count: 0,
    latest_date: null,
    regime: { regime: "unknown" }
  };
}

describe("regime source provenance", () => {
  it("configured benchmarks are real indices, not a single stock proxy", () => {
    const benchmarks = resolveStyleBenchmarks();
    assert.equal(resolveRegimeGateConfig().benchmark_symbol, "000300.SH");
    assert.ok(benchmarks.every((row) => /^(000300|000905|000852|399006|000688)\./.test(row.symbol)));
    assert.equal(benchmarks.some((row) => row.symbol === "000001.SZ"), false);
  });

  it("labels a fully resolved blend as real_index and not degraded", () => {
    const regime = resolveMultiBenchmarkRegime([
      { ...realBenchmark("000300.SH", "large_cap"), primary: true },
      realBenchmark("000905.SH", "mid_cap")
    ]);
    assert.equal(regime.regime_source, "real_index");
    assert.equal(regime.degraded, false);
    assert.equal(regime.overall.regime, "trending_up");
    assert.equal(regime.overall.benchmark_count, 2);
    assert.equal(regime.benchmark_provenance.length, 2);
    assert.equal(regime.benchmark_provenance[0].source, "tushare_index_daily");
  });

  it("blends only the indices that resolved and says so", () => {
    const regime = resolveMultiBenchmarkRegime([
      { ...realBenchmark("000300.SH", "large_cap"), primary: true },
      unavailableBenchmark("000688.SH", "star", "index_daily_returned_no_bars")
    ]);
    assert.equal(regime.regime_source, "real_index_partial");
    assert.equal(regime.degraded, true);
    assert.equal(regime.overall.benchmark_count, 1);
    assert.deepEqual(Object.keys(regime.style_regimes), ["large_cap"]);
    assert.equal(regime.benchmark_provenance[1].unavailable_reason, "index_daily_returned_no_bars");
  });

  it("with no index at all the regime is unknown and carries every reason", () => {
    const regime = resolveMultiBenchmarkRegime([
      unavailableBenchmark("000300.SH", "large_cap"),
      unavailableBenchmark("399006.SZ", "growth")
    ]);
    assert.equal(regime.regime_source, "unavailable");
    assert.equal(regime.overall.regime, "unknown");
    assert.equal(regime.overall.benchmark_count, 0);
    assert.deepEqual(regime.overall.unavailable_reasons, ["tushare_token_missing"]);
    assert.deepEqual(regime.style_regimes, {});
  });

  it("neutralises regime_weight to exactly 1 when no index resolved", () => {
    const regime = resolveMultiBenchmarkRegime([unavailableBenchmark("000300.SH", "large_cap")]);
    for (const signalType of ["momentum", "mean_reversion"]) {
      assert.equal(regimeWeight(regime, { signal_type: signalType }), 1);
      assert.equal(regimeWeight(regime.overall, { signal_type: signalType }), 1);
    }
  });

  it("still applies a bounded weight when the index is real", () => {
    const regime = resolveMultiBenchmarkRegime([{ ...realBenchmark("000300.SH", "large_cap"), primary: true }]);
    const weight = regimeWeight(regime, { signal_type: "momentum" });
    assert.notEqual(weight, 1);
    assert.ok(weight > 0.7 && weight < 1.1, `weight was ${weight}`);
  });

  it("hints tell the agent the index was missing rather than that the market is calm", () => {
    const unavailable = resolveMultiBenchmarkRegime([unavailableBenchmark("000300.SH", "large_cap")]);
    const hints = regimeScanHints(unavailable.overall).join(" ");
    assert.match(hints, /Index benchmarks unavailable/);
    assert.match(hints, /tushare_token_missing/);
    assert.match(hints, /regime_weight neutralised to 1/);

    const partial = resolveMultiBenchmarkRegime([
      { ...realBenchmark("000300.SH", "large_cap"), primary: true },
      unavailableBenchmark("000688.SH", "star")
    ]);
    assert.match(regimeScanHints(partial.overall).join(" "), /Only part of the index benchmark set resolved/);
  });
});
