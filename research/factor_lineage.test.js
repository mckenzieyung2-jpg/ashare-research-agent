const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildFactorLineage, lineageForStyle, resolveFactorWithLineage } = require("./factor_lineage");

describe("factor_lineage", () => {
  it("buildFactorLineage includes required fields", () => {
    const lineage = buildFactorLineage({
      source_module: "factor_lab",
      normalization_mode: "none",
      horizon: 5,
      factor_family: "momentum20",
      dependencies: ["ema20"]
    });
    assert.equal(lineage.source_module, "factor_lab");
    assert.equal(lineage.normalization_mode, "none");
    assert.equal(lineage.horizon, 5);
    assert.equal(lineage.factor_family, "momentum20");
    assert.deepEqual(lineage.dependencies, ["ema20"]);
    assert.ok(lineage.created_at);
  });

  it("lineageForStyle maps scanner style", () => {
    const lineage = lineageForStyle("scanner", { forward_horizon: 5 });
    assert.equal(lineage.factor_family, "scanner_technical");
    assert.equal(lineage.horizon, 5);
  });

  it("resolveFactorWithLineage returns values and lineage", () => {
    const bars = Array.from({ length: 30 }, (_, i) => ({
      date: `2026-01-${String(i + 1).padStart(2, "0")}`,
      open: 10,
      high: 11,
      low: 9,
      close: 10 + i * 0.01,
      volume: 1000 + i
    }));
    const { values, lineage } = resolveFactorWithLineage(bars, "momentum20", { forward_horizon: 5 });
    assert.equal(values.length, bars.length);
    assert.equal(lineage.factor_family, "momentum20");
  });
});
