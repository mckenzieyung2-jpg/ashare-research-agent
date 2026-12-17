const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  DEFAULT_WEIGHTS,
  resolveScoreContract,
  computeBaseSignalScore,
  compareScoreContractOnPitUniverse
} = require("./scanner_score_contract");

describe("scanner score contract", () => {
  it("keeps the historical 0.5/0.3/0.2 base score when no weights are configured", () => {
    const contract = resolveScoreContract(undefined);
    assert.deepEqual(contract.weights, DEFAULT_WEIGHTS);
    assert.equal(contract.router_writeback, false);
    assert.equal(computeBaseSignalScore(80, 60, 50, contract), Math.round(80 * 0.5 + 60 * 0.3 + 50 * 0.2));
    assert.equal(resolveScoreContract(undefined).weights_hash, contract.weights_hash);
  });

  it("ignores invalid weights and a request to enable router writeback", () => {
    const invalid = resolveScoreContract({ weights: { trend: 0.9, tape_heat: 0.9, risk: 0.9 }, router_writeback: true });
    assert.equal(invalid.weights_source, "default_invalid_config");
    assert.deepEqual(invalid.weights, DEFAULT_WEIGHTS);
    assert.equal(invalid.router_writeback, false);

    const configured = resolveScoreContract({
      weights: { trend: 0.2, tape_heat: 0.2, risk: 0.6 },
      router_writeback: true
    });
    assert.equal(configured.weights_source, "configured");
    assert.equal(configured.router_writeback, false);
    assert.equal(computeBaseSignalScore(80, 60, 50, configured), Math.round(80 * 0.2 + 60 * 0.2 + 50 * 0.6));
  });

  it("compares base scores on a monthly PIT universe without mutating rows or ranking", () => {
    const rows = [
      { symbol: "600519.SH", trend_score: 90, tape_heat_score: 40, risk_score: 20, marker: "keep" },
      { symbol: "000001.SZ", trend_score: 20, tape_heat_score: 40, risk_score: 90 },
      { symbol: "601899.SH", trend_score: 80, tape_heat_score: 80, risk_score: null },
      { symbol: "002594.SZ", trend_score: 70, tape_heat_score: 70, risk_score: 70 }
    ];
    const universe = {
      schema: "research_universe.monthly.v2",
      effective_as_of: "2026-08-01",
      members: ["600519.SH", { symbol: "000001.SZ" }, { symbol: "601899.SH" }]
    };
    const report = compareScoreContractOnPitUniverse({
      universe,
      rows,
      candidate_weights: { trend: 0.1, tape_heat: 0.1, risk: 0.8 }
    });

    assert.equal(rows[0].marker, "keep");
    assert.equal(Object.prototype.hasOwnProperty.call(rows[0], "active_base_signal_score"), false);
    assert.equal(report.schema, "scanner_score_pit_comparison.v1");
    assert.equal(report.status, "compared");
    assert.equal(report.ranking_changed, false);
    assert.equal(report.router_writeback, false);
    assert.equal(report.admission_decision_eligible, false);
    assert.equal(report.coverage.compared, 2);
    assert.equal(report.coverage.missing_component_scores, 1);
    assert.equal(report.coverage.out_of_universe, 1);
    assert.equal(report.rows[0].active_base_signal_score, Math.round(90 * 0.5 + 40 * 0.3 + 20 * 0.2));
    const activeWinner = [...report.rows].sort((a, b) => b.active_base_signal_score - a.active_base_signal_score)[0];
    const candidateWinner = [...report.rows].sort((a, b) => b.candidate_base_signal_score - a.candidate_base_signal_score)[0];
    assert.notEqual(activeWinner.symbol, candidateWinner.symbol);
    assert.ok(report.rank_overlap.spearman < 1);
  });

  it("withholds an empty universe and aggregates monthly snapshots", () => {
    const empty = compareScoreContractOnPitUniverse({
      universe: { schema: "pit_universe.v1", members: [] },
      rows: [{ symbol: "600519.SH", trend_score: 1, tape_heat_score: 1, risk_score: 1 }]
    });
    assert.equal(empty.status, "withheld");
    assert.equal(empty.reason, "pit_universe_members_missing");

    const months = compareScoreContractOnPitUniverse({
      universes: [
        { schema: "research_universe.monthly.v2", effective_as_of: "2026-07-01", members: ["600519.SH"] },
        { schema: "research_universe.monthly.v2", effective_as_of: "2026-08-01", members: ["000001.SZ"] }
      ],
      rows: [
        { symbol: "600519.SH", trend_score: 80, tape_heat_score: 60, risk_score: 50 },
        { symbol: "000001.SZ", trend_score: 50, tape_heat_score: 50, risk_score: 50 }
      ]
    });
    assert.equal(months.schema, "scanner_score_pit_comparison_set.v1");
    assert.equal(months.ranking_changed, false);
    assert.equal(months.month_count, 2);
    assert.deepEqual(months.months.map((month) => month.coverage.compared), [1, 1]);
  });
});
