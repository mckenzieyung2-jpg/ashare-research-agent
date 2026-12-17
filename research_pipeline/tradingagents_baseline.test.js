const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it, beforeEach, afterEach } = require("node:test");
const {
  buildEvidenceBundle,
  buildCommitteeSummary,
  validateCommitteeSummary,
  buildRunSignature,
  createCheckpoint,
  recordStage,
  successfulStage,
  createExperiment,
  finalizeExperiment,
  sealResearchDecision,
  settleResearchDecision,
  evaluateDecisions,
  getDecisionMemory
} = require("./index");

describe("TradingAgents-inspired evidence and decision lifecycle", () => {
  let root;
  let options;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "gabriella-decision-"));
    options = { artifacts_dir: root };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("preserves measured zero and distinguishes unavailable/degraded/failed/withheld", () => {
    const { record } = buildEvidenceBundle({
      experiment_id: "EXP_TEST",
      evidence: {
        pit_snapshot: { payload: { rows: 10 }, status: "succeeded" },
        data_health: { payload: { score: 0 }, status: "succeeded" },
        alpha: { payload: { rank_ic: 0 }, status: "degraded" },
        mtf: { status: "failed", error: "provider_error" },
        ml: { status: "withheld", missing_reason: "quality_gate" }
      }
    }, options);
    const status = Object.fromEntries(record.evidence.map((row) => [row.lane, row.status]));
    assert.equal(status.data_health, "succeeded");
    assert.equal(status.alpha, "degraded");
    assert.equal(status.mtf, "failed");
    assert.equal(status.ml, "withheld");
    assert.equal(status.backtest, "unavailable");
  });

  it("rejects committee references that are not in the bundle", () => {
    const bundle = buildEvidenceBundle({ evidence: {} }, options).record;
    assert.throws(() => validateCommitteeSummary({
      schema: "research_committee_summary.v1",
      verdict: "watch",
      evidence_refs: ["EVD_FAKE"],
      next_action: [],
      boundary: { shadow_only: true, autonomous_execution_allowed: false }
    }, bundle), /unknown evidence_id/);
  });

  it("uses stable run signatures and never downgrades successful checkpoints", () => {
    const input = { hypothesis_id: "HYP_A", symbols: ["600519.SH"], pit_snapshot_id: "SNAP_1", config_hash: "CFG", feature_set_version: "F1" };
    const a = buildRunSignature(input);
    const b = buildRunSignature({ ...input, symbols: ["600519.SH"] });
    assert.equal(a, b);
    createCheckpoint({ run_signature: a, experiment_id: "EXP_A" }, options);
    recordStage(a, "alpha:600519.SH", { status: "succeeded", result: { ok: true } }, options);
    recordStage(a, "alpha:600519.SH", { status: "failed", error: "late failure" }, options);
    assert.deepEqual(successfulStage(a, "alpha:600519.SH", options).result, { ok: true });
  });

  it("requires explicit sealing and excludes unsealed runs from memory", async () => {
    const created = createExperiment({ hypothesis_id: "HYP_A", symbols: ["600519.SH"], date_range: { end_date: "2026-01-02" } }, options);
    const bundle = buildEvidenceBundle({ experiment_id: created.experiment_id, hypothesis_id: "HYP_A", symbols: ["600519.SH"], evidence: { pit_snapshot: { payload: {} }, data_health: { payload: {} }, alpha: { payload: {} } } }, options).record;
    const summary = buildCommitteeSummary(bundle);
    finalizeExperiment(created.experiment_id, { path: created.path, status: "completed", evidence_bundle: bundle, committee_summary: summary }, options);
    assert.deepEqual(getDecisionMemory("2030-01-01", options), []);
    assert.throws(() => sealResearchDecision({ experiment_id: created.experiment_id }, options), /confirm=true/);
    const decision = sealResearchDecision({ experiment_id: created.experiment_id, confirm: true, as_of: "2026-01-02", horizon_trading_days: 2 }, options);
    assert.equal(decision.status, "pending_settlement");

    const bars = [
      { date: "2026-01-02", close: 10 },
      { date: "2026-01-05", close: 11 },
      { date: "2026-01-06", close: 12 }
    ];
    const benchmarkBars = bars.map((row, i) => ({ ...row, close: 10 + i * 0.25 }));
    const settlement = await settleResearchDecision(decision.decision_id, {
      ...options,
      known_at: "2026-01-07T00:00:00.000Z",
      barsResolver: async (symbol) => symbol === "000300.SH" ? benchmarkBars : bars
    });
    assert.equal(settlement.status, "resolved");
    assert.equal(getDecisionMemory("2026-01-06T23:59:59.000Z", options).length, 0);
    assert.equal(getDecisionMemory("2026-01-07T00:00:00.000Z", options).length, 1);
    const evaluation = evaluateDecisions({ as_of: "2026-01-08" }, options);
    assert.equal(evaluation.schema, "decision_evaluation.v1");
    assert.equal(evaluation.execution_simulation, false);
    assert.equal(evaluation.mutates_strategy_or_ledger, false);
  });
});
