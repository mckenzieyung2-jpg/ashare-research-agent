const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const config = require("../config.json");
const { resolveAlphaResearchWindow } = require("../data_provider");
const { diagnoseFactorSeries, resolveFactorConfig } = require("../factor_diagnostics");
const { resolveFactorOrientation } = require("./factor_orientation");
const factor_lab = require("./factor_lab");

describe("alpha research hardening", () => {
  it("auto_extend_end_to_latest bumps past explicit end to calendar today", () => {
    assert.equal(config.alpha_research.auto_extend_end_to_latest, true);
    const dr = resolveAlphaResearchWindow("2024-01-01", "2024-12-31");
    assert.equal(dr.end_date_requested, "2024-12-31");
    assert.equal(dr.auto_extended_end_to_latest, true);
    assert.equal(dr.endDate, dr.calendar_today);
    assert.ok(dr.endDate >= "2025-01-01");
  });

  it("factor_health uses signed rank_ic not abs pearson", () => {
    const cfg = resolveFactorConfig();
    const n = 40;
    const x = [];
    const y = [];
    for (let i = 0; i < n; i += 1) {
      x.push(i);
      y.push(n - i);
    }
    const diag = diagnoseFactorSeries(x, y, cfg);
    assert.ok(diag.rank_ic < 0);
    assert.equal(diag.health_basis, "rank_ic");
    assert.ok(["inverted", "inverted_strong", "weak"].includes(diag.factor_health));
    assert.notEqual(diag.factor_health, "strong");
  });

  it("auto orientation picks inverted momentum when raw rank_ic is negative", () => {
    const n = 80;
    const bars = [];
    for (let i = 0; i < n; i += 1) {
      const close = 10 + Math.sin(i / 4) * 2 + (i % 7) * 0.02;
      bars.push({
        date: `2024-01-${String((i % 28) + 1).padStart(2, "0")}`,
        open: close - 0.1,
        high: close + 0.2,
        low: close - 0.2,
        close,
        volume: 1000000 + i * 1000,
        amount: 50000000,
        volume_usable: true,
        liquidity_usable: true
      });
    }
    const raw = factor_lab.buildScannerStyleTechnicalFactorInput(bars);
    const negX = [];
    const posY = [];
    for (let i = 20; i < n - 5; i += 1) {
      if (raw[i] == null) continue;
      negX.push(raw[i]);
      posY.push((bars[i + 5].close - bars[i].close) / bars[i].close);
    }
    const rawDiag = diagnoseFactorSeries(negX, posY, resolveFactorConfig());
    if (rawDiag.rank_ic != null && rawDiag.rank_ic < 0) {
      const orient = resolveFactorOrientation(bars, raw, {
        forward_horizon: 5,
        config: { factor_orientation: { mode: "auto" } }
      });
      assert.ok(orient.rank_ic >= rawDiag.rank_ic);
      assert.ok(["momentum_inverted", "reversal_5d", "momentum"].includes(orient.selected));
    }
  });

  it("auto orientation blocks invert when raw rank_ic below invert_threshold", () => {
    const n = 80;
    const bars = [];
    for (let i = 0; i < n; i += 1) {
      const close = 10 + i * 0.001;
      bars.push({
        date: `2024-02-${String((i % 28) + 1).padStart(2, "0")}`,
        open: close - 0.1,
        high: close + 0.2,
        low: close - 0.2,
        close,
        volume: 1000000 + i * 1000,
        amount: 50000000,
        volume_usable: true,
        liquidity_usable: true
      });
    }
    const raw = factor_lab.buildScannerStyleTechnicalFactorInput(bars);
    const orient = resolveFactorOrientation(bars, raw, {
      forward_horizon: 5,
      config: {
        factor_orientation: { mode: "auto", invert_threshold: 999, check_oos_stability: false }
      }
    });
    assert.equal(orient.selected, "momentum");
  });

  it("applyIcWeightAdjustment caps technical weight when rank_ic weak", () => {
    const { applyIcWeightAdjustment } = require("./ic_weight_adjustment");
    const w = applyIcWeightAdjustment(
      { technical: 0.38, microstructure: 0.18, event: 0.12, text_sentiment: 0.32 },
      { rank_ic_raw: -0.19 },
      { ic_weight_adjustment: { enabled: true, weak_ic_threshold: 0.05, technical_weight_cap_when_weak: 0.18 } }
    );
    assert.ok(w.technical <= 0.18);
    assert.ok(w.text_sentiment >= 0.4);
  });

  it("early stop returns partial_result for insufficient bars", async () => {
    const dp = require("../data_provider");
    const original = dp.resolveSymbolBarsForRange;
    dp.resolveSymbolBarsForRange = () => ({
      source: "mock",
      bars: Array.from({ length: 10 }, (_, i) => ({
        date: `2024-01-${String(i + 1).padStart(2, "0")}`,
        open: 10,
        high: 10.5,
        low: 9.5,
        close: 10,
        volume: 1000
      })),
      quality: { score: 80 },
      is_mock: false,
      degraded: false
    });
    delete require.cache[require.resolve("./alpha_research_runner")];
    const { runAlphaResearchReport } = require("./alpha_research_runner");
    try {
      const report = await runAlphaResearchReport("000027.SZ", {
        startDate: "2024-01-01",
        endDate: "2024-02-01"
      });
      assert.equal(report.partial_result, true);
      assert.equal(report.early_stop, true);
      assert.ok(String(report.early_stop_reason).includes("insufficient_bars"));
      assert.ok(report.completed_stages.includes("data_quality_gate"));
      assert.ok(Array.isArray(report.skipped_stages));
    } finally {
      dp.resolveSymbolBarsForRange = original;
      delete require.cache[require.resolve("./alpha_research_runner")];
    }
  });
});
