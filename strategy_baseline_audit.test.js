const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  distribution,
  runStrategyBaselineAudit,
  runMonthlyPitStrategyBaselineAudit,
  buildMonthlyPitJobs
} = require("./strategy_baseline_audit");

describe("strategy baseline audit", () => {
  it("summarizes distributions without selecting or promoting a winner", () => {
    const compareFn = (symbol, _start, _end, strategies) => ({
      data_source: "fixture",
      metrics: strategies.map((strategy, index) => ({
        strategy,
        symbol,
        total_return_pct: symbol === "AAA" ? index + 1 : -(index + 1) / 2,
        max_drawdown_pct: index + 2,
        sharpe_ratio: index / 10,
        profit_factor: 1 + index / 10,
        trade_count: 4,
        closed_round_trips: 2,
        trade_regime_summary: {
          buckets: [{
            regime: symbol === "AAA" ? "trending_up" : "sideways",
            entry_count: 2,
            exit_count: 2,
            closed_round_trips: 2,
            realized_pnl_cny: 10,
            winning_round_trips: 1
          }]
        },
        regime: { regime: "sideways" }
      }))
    });
    const report = runStrategyBaselineAudit({
      symbols: ["AAA", "BBB"],
      startDate: "2024-01-01",
      endDate: "2024-12-31",
      strategyNames: ["ema_macd_vol", "breakout"],
      compareFn,
      thresholds: {
        minimum_successful_symbols: 2,
        minimum_total_trades: 8,
        minimum_closed_round_trips: 4,
        minimum_symbols_with_trades: 2,
        minimum_entry_regimes: 2,
        maximum_failure_ratio: 0
      }
    });

    assert.equal(report.schema, "strategy_baseline_audit.v1");
    assert.equal(report.conclusion.winner_selected, false);
    assert.deepEqual(report.conclusion.promoted_strategies, []);
    assert.equal(report.execution.dynamic_router_enabled, false);
    assert.equal(report.strategies[0].entry_regime_evidence.length, 2);
    assert.equal(report.strategies[0].evidence_assessment.evidence_status, "FEASIBILITY_EVIDENCE_READY");
    assert.equal(report.strategies[0].evidence_assessment.admission_decision_eligible, false);
    assert.equal(report.strategies[0].evidence_assessment.checks.point_in_time_history.pass, false);
  });

  it("records symbol failures as evidence instead of aborting the basket", () => {
    const report = runStrategyBaselineAudit({
      symbols: ["OK", "BAD"],
      startDate: "2024-01-01",
      endDate: "2024-12-31",
      strategyNames: ["breakout"],
      compareFn: (symbol) => {
        if (symbol === "BAD") throw new Error("no bars");
        return { metrics: [{ strategy: "breakout", symbol, total_return_pct: 1, max_drawdown_pct: 2, trade_count: 1 }] };
      }
    });
    assert.equal(report.failures.length, 1);
    assert.equal(report.failures[0].symbol, "BAD");
    assert.equal(report.strategies[0].evidence_assessment.evidence_status, "INSUFFICIENT_EVIDENCE");
  });

  it("uses interpolated percentiles", () => {
    assert.deepEqual(distribution([1, 2, 3, 4]), {
      count: 4,
      mean: 2.5,
      median: 2.5,
      p25: 1.75,
      p75: 3.25,
      min: 1,
      max: 4
    });
  });

  it("runs each symbol only inside its active monthly PIT membership interval", () => {
    const calls = [];
    const universe = {
      point_in_time: true,
      snapshots: [
        { version_id: "jan", effective_from: "2024-01-02", members: [{ symbol: "AAA" }] },
        { version_id: "feb", effective_from: "2024-02-01", members: [{ symbol: "BBB" }] }
      ]
    };
    const report = runMonthlyPitStrategyBaselineAudit({
      monthlyUniverse: universe,
      startDate: "2024-01-01",
      endDate: "2024-02-29",
      strategyNames: ["breakout"],
      compareFn: (symbol, start, end, strategies) => {
        calls.push({ symbol, start, end });
        return { data_source: "fixture", metrics: strategies.map((strategy) => ({
          strategy, symbol, total_return_pct: 1, max_drawdown_pct: 1,
          sharpe_ratio: 0.2, profit_factor: 1.1, trade_count: 2, closed_round_trips: 1,
          trade_regime_summary: { buckets: [] }
        })) };
      }
    });
    assert.deepEqual(calls, [
      { symbol: "AAA", start: "2024-01-02", end: "2024-01-31" },
      { symbol: "BBB", start: "2024-02-01", end: "2024-02-29" }
    ]);
    assert.equal(report.schema, "strategy_baseline_audit.v2");
    assert.equal(report.universe.integrity.universe_mode, "monthly_point_in_time_membership_segments");
    assert.equal(report.universe.integrity.point_in_time_history, true);
    assert.equal(report.conclusion.winner_selected, false);
    assert.equal(report.execution.dynamic_router_enabled, false);
  });

  it("buildMonthlyPitJobs never uses members before their effective snapshot", () => {
    const jobs = buildMonthlyPitJobs({ snapshots: [
      { effective_from: "2024-03-01", members: [{ symbol: "NEW" }] }
    ] }, "2024-01-01", "2024-03-31");
    assert.deepEqual(jobs.map((job) => [job.symbol, job.startDate, job.endDate]), [
      ["NEW", "2024-03-01", "2024-03-31"]
    ]);
  });
});
