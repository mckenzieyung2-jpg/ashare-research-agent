const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { sortScanRows, SORT_FIELDS } = require("./scanner_modes");
const { toDetailedResultRow } = require("./market_scanner");
const { compactScanPayload } = require("./scan_output_compact");

function row(symbol, overrides = {}) {
  return { symbol, final_score: 50, ...overrides };
}

describe("relative alpha sorting and output", () => {
  it("exposes the two relative-alpha sort keys", () => {
    assert.ok(SORT_FIELDS.has("excess_return_20d"));
    assert.ok(SORT_FIELDS.has("relative_strength_20d"));
  });

  it("ranks by excess return, highest first", () => {
    const sorted = sortScanRows(
      [row("A", { excess_return_20d: -2 }), row("B", { excess_return_20d: 8 }), row("C", { excess_return_20d: 3 })],
      "excess_return_20d"
    );
    assert.deepEqual(sorted.map((r) => r.symbol), ["B", "C", "A"]);
  });

  it("puts rows with no benchmark below genuine underperformers", () => {
    const sorted = sortScanRows(
      [row("NO_BENCH", { excess_return_20d: null }), row("LOSER", { excess_return_20d: -9 })],
      "excess_return_20d"
    );
    assert.deepEqual(sorted.map((r) => r.symbol), ["LOSER", "NO_BENCH"]);
  });

  it("leaves the default final_score ordering untouched", () => {
    const sorted = sortScanRows(
      [row("A", { final_score: 40, excess_return_20d: 99 }), row("B", { final_score: 80 })],
      "final_score"
    );
    assert.deepEqual(sorted.map((r) => r.symbol), ["B", "A"]);
  });

  it("carries benchmark provenance and excess fields into output rows", () => {
    const detailed = toDetailedResultRow({
      symbol: "600519.SH",
      name: "贵州茅台",
      final_score: 70,
      benchmark_symbol: "000300.SH",
      benchmark_name: "沪深300",
      benchmark_confidence: "high",
      benchmark_reason: "main_board_large_cap",
      excess_return_5d: 1.2,
      excess_return_20d: 6,
      excess_return_60d: -3,
      relative_strength_20d: 5.77,
      beta_60d: 0.9,
      relative_alpha: {
        available: true,
        benchmark_symbol: "000300.SH",
        excess_return_20d: 6,
        relative_strength_20d: 5.77
      }
    });
    assert.equal(detailed.benchmark_symbol, "000300.SH");
    assert.equal(detailed.excess_return_20d, 6);
    assert.equal(detailed.relative_strength_20d, 5.77);
    assert.equal(detailed.relative_alpha.available, true);
    assert.equal(detailed.score_breakdown.relative_alpha.affects_final_score, false);
    assert.equal(detailed.score_breakdown.relative_alpha.excess_return_20d, 6);
  });

  it("compact agent output keeps excess return but not the full alpha object", () => {
    const compact = compactScanPayload({
      mode: "scan_top",
      strong_candidates: [
        {
          symbol: "600519.SH",
          final_score: 70,
          benchmark_symbol: "000300.SH",
          benchmark_confidence: "high",
          excess_return_20d: 6,
          relative_strength_20d: 5.77,
          relative_alpha: { available: true, alignment: { stock_bars: 250 } }
        }
      ]
    });
    const out = compact.strong_candidates[0];
    assert.equal(out.excess_return_20d, 6);
    assert.equal(out.benchmark_symbol, "000300.SH");
    assert.equal(out.relative_alpha, undefined);
  });

  it("index provenance survives into the compact universe_meta", () => {
    const compact = compactScanPayload({
      mode: "scan_top",
      universe_meta: {
        index_data: {
          provider: "tushare_index_daily",
          available: [],
          unavailable: { "000300.SH": "tushare_token_missing" },
          fallback_policy: "index_only_no_mock_no_stock_proxy"
        },
        market_regime: { regime_source: "unavailable" }
      }
    });
    assert.equal(compact.universe_meta.regime_source, "unavailable");
    assert.equal(compact.universe_meta.index_data.unavailable["000300.SH"], "tushare_token_missing");
  });
});
