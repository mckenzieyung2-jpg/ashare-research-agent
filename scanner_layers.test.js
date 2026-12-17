const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveLayeredScanConfig,
  pickSymbolsForLayer,
  resolveValidationLayer,
  LAYER_LITE,
  LAYER_FACTOR,
  LAYER_FULL
} = require("./scanner_layers");

describe("scanner_layers", () => {
  it("resolveLayeredScanConfig defaults to lightweight interactive tiers", () => {
    const cfg = resolveLayeredScanConfig({});
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.factor_diagnostics_top_k, 12);
    assert.equal(cfg.full_validation_top_k, 4);
  });

  it("pickSymbolsForLayer assigns nested tiers", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      symbol: `${String(i).padStart(6, "0")}.SZ`,
      final_score: 100 - i,
      early_signal_score: 0
    }));
    const { factorSyms, fullSyms } = pickSymbolsForLayer(rows, {
      factor_diagnostics_top_k: 25,
      full_validation_top_k: 8
    });
    assert.ok(factorSyms.size >= 25);
    assert.ok(fullSyms.size >= 8);
    assert.equal(resolveValidationLayer("000000.SZ", factorSyms, fullSyms), LAYER_FULL);
    assert.equal(resolveValidationLayer("000024.SZ", factorSyms, fullSyms), LAYER_FACTOR);
    assert.equal(resolveValidationLayer("000029.SZ", factorSyms, fullSyms), LAYER_LITE);
  });

  it("pickSymbolsForLayer unions high early_signal names into factor tier", () => {
    const rows = [
      ...Array.from({ length: 15 }, (_, i) => ({
        symbol: `${String(i).padStart(6, "0")}.SZ`,
        final_score: 80 - i,
        early_signal_score: 30
      })),
      { symbol: "999999.SZ", final_score: 15, early_signal_score: 96 }
    ];
    const { factorSyms } = pickSymbolsForLayer(rows, {
      factor_diagnostics_top_k: 8,
      full_validation_top_k: 3
    });
    assert.ok(factorSyms.has("999999.SZ"));
  });
});
