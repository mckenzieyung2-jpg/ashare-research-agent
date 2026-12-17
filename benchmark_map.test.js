const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { resolveBenchmarkForSymbol, resolveBenchmarkSymbols, resolveBoard, capThresholds } = require("./benchmark_map");

const LARGE_CAP = capThresholds().large_cap_min_cny * 2;
const MID_CAP = capThresholds().mid_cap_min_cny * 2;
const SMALL_CAP = capThresholds().mid_cap_min_cny / 2;

describe("benchmark_map", () => {
  it("routes STAR and ChiNext by code prefix alone", () => {
    const star = resolveBenchmarkForSymbol("688981.SH");
    assert.equal(star.benchmark_symbol, "000688.SH");
    assert.equal(star.benchmark_confidence, "high");
    assert.equal(star.board, "star");

    const chinext = resolveBenchmarkForSymbol("300750.SZ");
    assert.equal(chinext.benchmark_symbol, "399006.SZ");
    assert.equal(chinext.board, "chinext");
  });

  it("splits the main board by float market cap", () => {
    assert.equal(
      resolveBenchmarkForSymbol("600519.SH", { float_market_cap: LARGE_CAP }).benchmark_symbol,
      "000300.SH"
    );
    assert.equal(
      resolveBenchmarkForSymbol("601398.SH", { float_market_cap: MID_CAP }).benchmark_symbol,
      "000905.SH"
    );
    assert.equal(
      resolveBenchmarkForSymbol("000027.SZ", { float_market_cap: SMALL_CAP }).benchmark_symbol,
      "000852.SH"
    );
  });

  it("falls back to CSI300 with low confidence when market cap is missing", () => {
    const row = resolveBenchmarkForSymbol("600519.SH");
    assert.equal(row.benchmark_symbol, "000300.SH");
    assert.equal(row.benchmark_confidence, "low");
    assert.equal(row.benchmark_reason, "main_board_float_market_cap_unavailable");
  });

  it("treats 002/003 as mid cap by default but still respects a known cap", () => {
    const noMeta = resolveBenchmarkForSymbol("002594.SZ");
    assert.equal(noMeta.benchmark_symbol, "000905.SH");
    assert.equal(noMeta.benchmark_confidence, "medium");

    assert.equal(
      resolveBenchmarkForSymbol("002594.SZ", { float_market_cap: LARGE_CAP }).benchmark_symbol,
      "000300.SH"
    );
    assert.equal(
      resolveBenchmarkForSymbol("002594.SZ", { float_market_cap: SMALL_CAP }).benchmark_symbol,
      "000852.SH"
    );
  });

  it("flags unrecognised prefixes rather than guessing silently", () => {
    const row = resolveBenchmarkForSymbol("900901.SH");
    assert.equal(row.board, null);
    assert.equal(row.benchmark_confidence, "low");
    assert.equal(row.benchmark_reason, "unrecognised_symbol_prefix");
  });

  it("ignores non-positive or non-numeric market caps", () => {
    for (const cap of [0, -1, "n/a", null]) {
      const row = resolveBenchmarkForSymbol("600519.SH", { float_market_cap: cap });
      assert.equal(row.benchmark_confidence, "low", `cap=${cap} should not be trusted`);
    }
  });

  it("resolveBoard maps every documented prefix family", () => {
    assert.equal(resolveBoard("688001.SH"), "star");
    assert.equal(resolveBoard("301001.SZ"), "chinext");
    assert.equal(resolveBoard("003816.SZ"), "sz_sme");
    assert.equal(resolveBoard("605388.SH"), "sh_main");
    assert.equal(resolveBoard("001979.SZ"), "sz_main");
    assert.equal(resolveBoard("not-a-symbol"), null);
  });

  it("collapses a universe into the distinct set of indices to prefetch", () => {
    const symbols = resolveBenchmarkSymbols(
      ["688981.SH", "300750.SZ", "600519.SH", "601398.SH"],
      new Map([
        ["600519.SH", { float_market_cap: LARGE_CAP }],
        ["601398.SH", { float_market_cap: LARGE_CAP }]
      ])
    );
    assert.deepEqual(symbols.sort(), ["000300.SH", "000688.SH", "399006.SZ"]);
  });
});
