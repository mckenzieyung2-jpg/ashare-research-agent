"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { buildStrategyOosComparison } = require("./strategy_oos_comparison");
const { buildPortfolioShadowValidation } = require("./portfolio_shadow_validation");
const { buildPerformanceDifferential } = require("./performance_differential");

describe("governed shadow validation", () => {
  const identity = { universe_hash: "u", dataset_hash: "d", execution_hash: "e", cost_hash: "c" };
  it("compares fixed and router evidence without selecting or promoting a winner", () => {
    const report = buildStrategyOosComparison({
      fixedReport: { ...identity, period: { start: "2027-01-01", end: "2027-03-31" }, metrics: { total_return: 0.1 } },
      routerReport: { ...identity, period: { start: "2027-01-01", end: "2027-03-31" }, metrics: { total_return: 0.12 } },
      sealedState: { status: "completed_reviewed", protocol_hash: "p" },
      protocolHash: "p"
    });
    assert.equal(report.schema, "strategy_oos_comparison.v1");
    assert.equal(report.comparison.total_return.delta, 0.02);
    assert.equal(report.winner_selected, false);
    assert.equal(report.promotion.automatic, false);
    assert.equal(report.promotion.maximum_status, "experimental_shadow");
  });

  it("rejects comparisons from different PIT universes", () => {
    assert.throws(() => buildStrategyOosComparison({
      fixedReport: { ...identity, period: {} },
      routerReport: { ...identity, universe_hash: "other", period: {} },
      sealedState: { status: "completed", protocol_hash: "p" }, protocolHash: "p"
    }), /universe_hash mismatch/);
  });

  it("keeps portfolio and external engines shadow-only when artifacts are absent", () => {
    const candidates = [
      { symbol: "AAA", sector: "tech", volatility: 0.2, data_quality_score: 90 },
      { symbol: "BBB", sector: "finance", volatility: 0.1, data_quality_score: 90 }
    ];
    const portfolio = buildPortfolioShadowValidation(candidates, { max_symbols: 2 });
    assert.equal(portfolio.allocation_authority_changed, false);
    assert.equal(portfolio.skfolio_shadow.available, false);
    const perf = buildPerformanceDifferential({ gabriella: { metrics: { total_return: 0.1 } } });
    assert.equal(perf.manifoldbt_shadow.available, false);
    assert.equal(perf.execution_semantics_authority, "Gabriella_A_share_engine");
  });

  it("ships the next sealed protocol explicitly unarmed", () => {
    const protocol = JSON.parse(fs.readFileSync(path.join(__dirname, "protocols", "strategy_router_next_unarmed_v1.json"), "utf8"));
    assert.equal(protocol.status, "unarmed");
    assert.equal(protocol.dates.sealed_signal_start, null);
    assert.equal(protocol.controls.human_arm_required, true);
    assert.equal(protocol.controls.automatic_promotion, false);
  });
});
