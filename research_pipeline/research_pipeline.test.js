const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const {
  registerHypothesis,
  getHypothesis,
  listHypotheses,
  updateHypothesisStatus,
  updateHypothesisValidation,
  assertTransition,
  buildHypothesisReview
} = require("./hypothesis_registry");
const {
  createExperiment,
  finalizeExperiment,
  getExperiment,
  listExperiments
} = require("./experiment_registry");
const {
  buildDatasetSnapshot,
  buildBatchDatasetSnapshot,
  getDatasetSnapshot
} = require("./dataset_snapshot");
const {
  evaluatePromotion,
  evaluateBatchPromotion,
  promoteHypothesis,
  collectEvidenceDimensions,
  classifyOverfitWarning,
  buildCrossSectionEvidenceFromResults
} = require("./promotion_gate");
const { buildReproducibilityFingerprint, diffReproducibilitySummary } = require("./artifact_store");

function passingPromotionEvidence() {
  return {
    gate: { accepted: true, hard_reject: false, soft_reject: false, confidence_level: "high" },
    bundle: {
      factor_diagnostics: { sample_size: 100, usable: true },
      rolling_ic: { usable: true, rank_ic_ir: 0.25 },
      robustness: { usable: true, verdict: "stable" },
      overfit: { usable: true, warning: null }
    },
    snapshot: { is_mock: false, degraded: false }
  };
}

function passingFinalizePayload(extra = {}) {
  const evidence = passingPromotionEvidence();
  return {
    status: "completed",
    research_quality_score: 72,
    promotion_evidence: evidence,
    validation_results: { gate: evidence.gate },
    snapshot: evidence.snapshot,
    promotion_decision: { decision: "promote", next_stage: "candidate" },
    ...extra
  };
}
const { runResearchPipeline } = require("./pipeline_runner");
const { transitionHypothesis, retireHypothesis, getLifecycleHistory } = require("./lifecycle_manager");
const { startIncubation, getIncubation, buildIncubationReview } = require("./incubation_tracker");
const { buildExecutionReview, attributeTrade, classifyTradeAttribution } = require("./execution_review");
const { buildDecayReview, assessDecay } = require("./decay_monitor");
const { formatRunCommand } = require("./cli_helpers");

const ROOT = path.join(__dirname, "..");

function makeBars(n = 120, prefix = "2024-01") {
  const bars = [];
  let close = 100;
  for (let i = 0; i < n; i += 1) {
    const day = String(i + 1).padStart(2, "0");
    close += (i % 7 === 0 ? 1.2 : -0.3);
    bars.push({
      date: `${prefix}-${day}`,
      open: close - 0.5,
      high: close + 1,
      low: close - 1,
      close,
      volume: 1_000_000 + i * 1000
    });
  }
  return bars;
}

function makeSession(symbol, bars) {
  return {
    symbol,
    startDate: bars[0].date,
    endDate: bars[bars.length - 1].date,
    useCase: "backtest",
    source: "fixture",
    bars,
    quality: { score: 85, usable: true, is_mock: false, degraded: false },
    key: `fixture|${symbol}`
  };
}

describe("research_pipeline", () => {
  let tmpRoot;
  let options;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rp-test-"));
    options = { artifacts_dir: tmpRoot };
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("registers hypothesis with generated id and persists", () => {
    const { hypothesis_id, record } = registerHypothesis(
      {
        title: "breakout with low crowding confirmation",
        family: "technical_breakout",
        factor_style: "scanner"
      },
      options
    );
    assert.match(hypothesis_id, /^HYP_TECHNICAL_BREAKOUT_\d{3}$/);
    assert.equal(record.status, "draft");
    const loaded = getHypothesis(hypothesis_id, options);
    assert.equal(loaded.title, record.title);
  });

  it("rejects illegal status transition", () => {
    const { hypothesis_id } = registerHypothesis({ title: "t", family: "x" }, options);
    assert.throws(() => assertTransition("draft", "active"));
    updateHypothesisStatus(hypothesis_id, "validated", {}, options);
    assert.throws(() => updateHypothesisStatus(hypothesis_id, "active", {}, options));
  });

  it("lists hypotheses by status", () => {
    registerHypothesis({ title: "a", family: "a" }, options);
    const { hypothesis_id } = registerHypothesis({ title: "b", family: "b" }, options);
    updateHypothesisStatus(hypothesis_id, "validated", {}, options);
    const drafts = listHypotheses({ status: "draft" }, options);
    const validated = listHypotheses({ status: "validated" }, options);
    assert.equal(drafts.total, 1);
    assert.equal(validated.total, 1);
  });

  it("creates and finalizes experiment artifact under date directory", () => {
    const created = createExperiment({ hypothesis_id: "HYP_TEST_001", symbol: "600519.SH" }, options);
    assert.ok(created.path.includes(path.join("experiments")));
    finalizeExperiment(
      created.experiment_id,
      {
        path: created.path,
        date: created.date,
        status: "completed",
        research_quality_score: 70,
        promotion_decision: { decision: "hold" },
        reproducibility: { config_hash: "abc", feature_set_version: "def" }
      },
      options
    );
    const loaded = getExperiment(created.experiment_id, options);
    assert.equal(loaded.status, "completed");
    assert.equal(loaded.research_quality_score, 70);
    assert.equal(loaded.reproducibility.config_hash, "abc");
  });

  it("buildDatasetSnapshot produces stable snapshot_id and reproducibility", () => {
    const bars = makeBars(80);
    const session = makeSession("600519.SH", bars);
    const a = buildDatasetSnapshot({ symbol: "600519.SH", barsSession: session, options });
    const b = buildDatasetSnapshot({ symbol: "600519.SH", barsSession: session, options });
    assert.equal(a.snapshot_id, b.snapshot_id);
    assert.equal(a.record.symbol_count, 1);
    assert.ok(a.record.reproducibility.config_hash);
    assert.ok(a.record.feature_set_version);
    assert.equal(a.record.is_mock, false);
  });

  it("buildBatchDatasetSnapshot records symbol_count", () => {
    const bars1 = makeBars(80);
    const bars2 = makeBars(80, "2024-02");
    const sessions = {
      "600519.SH": makeSession("600519.SH", bars1),
      "000001.SZ": makeSession("000001.SZ", bars2)
    };
    const built = buildBatchDatasetSnapshot({
      symbols: ["600519.SH", "000001.SZ"],
      sessions,
      dateRange: { start_date: bars1[0].date, end_date: bars1[bars1.length - 1].date },
      options
    });
    assert.equal(built.record.symbol_count, 2);
    assert.equal(built.record.per_symbol.length, 2);
    const loaded = getDatasetSnapshot(built.snapshot_id, options);
    assert.equal(loaded.symbol_count, 2);
  });

  it("config_hash changes when factor_style or promotion_gate changes", () => {
    const baseCfg = require("../config.json");
    const base = buildReproducibilityFingerprint({
      cfg: baseCfg,
      factorStyle: "scanner",
      runnerMode: "alpha_research",
      useCase: "alpha_research"
    });
    const otherStyle = buildReproducibilityFingerprint({
      cfg: baseCfg,
      factorStyle: "mtf",
      runnerMode: "alpha_research",
      useCase: "alpha_research"
    });
    const cfg2 = {
      ...baseCfg,
      research_pipeline: {
        ...baseCfg.research_pipeline,
        promotion_gate: {
          ...baseCfg.research_pipeline.promotion_gate,
          min_research_quality_score: 99
        }
      }
    };
    const otherGate = buildReproducibilityFingerprint({
      cfg: cfg2,
      factorStyle: "scanner",
      runnerMode: "alpha_research",
      useCase: "alpha_research"
    });
    assert.notEqual(base.config_hash, otherStyle.config_hash);
    assert.notEqual(base.config_hash, otherGate.config_hash);
  });

  it("evaluatePromotion rejects mock snapshot with rationale", () => {
    const decision = evaluatePromotion({
      gate: { accepted: true, hard_reject: false, soft_reject: false },
      research_quality_score: { score: 80 },
      snapshot: { is_mock: true, degraded: false }
    });
    assert.equal(decision.decision, "reject");
    assert.ok(decision.blocking_risks.includes("mock_data_in_snapshot"));
    assert.ok(decision.rationale);
    assert.ok(decision.evidence_summary);
  });

  it("evaluatePromotion promotes strong gate + rqs with evidence", () => {
    const decision = evaluatePromotion({
      gate: { accepted: true, hard_reject: false, soft_reject: false, confidence_level: "high" },
      bundle: {
        factor_diagnostics: { sample_size: 100, usable: true },
        rolling_ic: { usable: true, rank_ic_ir: 0.25 },
        robustness: { usable: true, verdict: "stable" },
        overfit: { usable: true, warning: null }
      },
      research_quality_score: { score: 72 },
      snapshot: { is_mock: false, degraded: false }
    });
    assert.equal(decision.decision, "promote");
    assert.equal(decision.next_stage, "candidate");
    assert.ok(decision.gating_result.research_quality_score === 72);
  });

  it("evaluatePromotion holds on soft reject", () => {
    const decision = evaluatePromotion({
      gate: { accepted: true, hard_reject: false, soft_reject: true },
      bundle: {
        factor_diagnostics: { sample_size: 100, usable: true }
      },
      research_quality_score: { score: 72 },
      snapshot: { is_mock: false, degraded: false }
    });
    assert.equal(decision.decision, "hold");
    assert.ok(decision.required_checks.includes("resolve_soft_reject_reasons"));
  });

  it("collectEvidenceDimensions treats missing sample_size as inadequate", () => {
    const dims = collectEvidenceDimensions({
      gate: { accepted: true, hard_reject: false },
      bundle: { factor_diagnostics: { usable: true } },
      research_quality_score: { score: 80 }
    });
    assert.equal(dims.sample_adequacy.adequate, false);
    assert.equal(dims.sample_adequacy.sample_size, 0);
  });

  it("collectEvidenceDimensions flags unstable robustness", () => {
    const dims = collectEvidenceDimensions({
      gate: { accepted: false, hard_reject: true },
      bundle: {
        factor_diagnostics: { sample_size: 10 },
        robustness: { usable: true, verdict: "unstable_sign" },
        overfit: { warning: "ic_sign_flip_out_of_sample" }
      },
      research_quality_score: { score: 40 }
    });
    assert.equal(dims.robustness.stable, false);
    assert.equal(dims.overfit.warning, "ic_sign_flip_out_of_sample");
  });

  it("promoteHypothesis requires completed experiment with promote decision", () => {
    const { hypothesis_id } = registerHypothesis({ title: "promo", family: "p" }, options);
    updateHypothesisStatus(hypothesis_id, "validated", {}, options);
    const created = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
    finalizeExperiment(
      created.experiment_id,
      {
        path: created.path,
        date: created.date,
        ...passingFinalizePayload()
      },
      options
    );
    const result = promoteHypothesis(hypothesis_id, created.experiment_id, options);
    assert.equal(result.status, "candidate");
  });

  it("promoteHypothesis rejects tampered promote decision without evidence", () => {
    const { hypothesis_id } = registerHypothesis({ title: "tamper", family: "tp" }, options);
    updateHypothesisStatus(hypothesis_id, "validated", {}, options);
    const created = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
    finalizeExperiment(
      created.experiment_id,
      {
        path: created.path,
        date: created.date,
        status: "completed",
        promotion_decision: { decision: "promote", next_stage: "candidate" }
      },
      options
    );
    assert.throws(
      () => promoteHypothesis(hypothesis_id, created.experiment_id, options),
      /missing evidence|live gate replay/
    );
  });

  it("runResearchPipeline single symbol returns per_symbol_results and reproducibility", async () => {
    const { hypothesis_id } = registerHypothesis(
      {
        title: "pipeline smoke",
        family: "scanner",
        factor_style: "scanner",
        holding_horizon_days: 5
      },
      options
    );
    const bars = makeBars(120);
    const manifest = await runResearchPipeline({
      hypothesis_id,
      symbol: "600519.SH",
      runner_mode: "validation_report",
      start_date: bars[0].date,
      end_date: bars[bars.length - 1].date,
      barsSession: makeSession("600519.SH", bars),
      artifacts_dir: tmpRoot
    });

    assert.equal(manifest.ok, true);
    assert.equal(manifest.per_symbol_results.length, 1);
    assert.ok(manifest.reproducibility.config_hash);
    assert.equal(manifest.aggregate_summary.symbol_count, 1);
    assert.ok(manifest.promotion_evidence);
    assert.ok(manifest.artifact_path);
    assert.ok(fs.existsSync(manifest.artifact_path));

    const exp = getExperiment(manifest.experiment_id, options);
    assert.ok(exp.per_symbol_results);
    assert.ok(exp.aggregate_summary);
    assert.ok(exp.reproducibility);

    const hyp = getHypothesis(hypothesis_id, options);
    assert.equal(hyp.last_validation_id, manifest.experiment_id);
  });

  it("runResearchPipeline multi symbol batch aggregates results", async () => {
    const { hypothesis_id } = registerHypothesis(
      { title: "batch", family: "batch", factor_style: "scanner" },
      options
    );
    const bars1 = makeBars(120);
    const bars2 = makeBars(120, "2024-02");
    const manifest = await runResearchPipeline({
      hypothesis_id,
      symbols: ["600519.SH", "000001.SZ"],
      runner_mode: "validation_report",
      start_date: bars1[0].date,
      end_date: bars1[bars1.length - 1].date,
      barsSessions: {
        "600519.SH": makeSession("600519.SH", bars1),
        "000001.SZ": makeSession("000001.SZ", bars2)
      },
      artifacts_dir: tmpRoot
    });

    assert.equal(manifest.per_symbol_results.length, 2);
    assert.equal(manifest.aggregate_summary.symbol_count, 2);
    assert.equal(manifest.aggregate_summary.completed, 2);
    const snap = getDatasetSnapshot(manifest.dataset_snapshot_id, options);
    assert.equal(snap.symbol_count, 2);
    assert.ok(manifest.promotion_decision.rationale);
  });

  it("buildHypothesisReview returns required fields", () => {
    const { hypothesis_id } = registerHypothesis({ title: "review me", family: "r" }, options);
    const created = createExperiment({ hypothesis_id, symbols: ["600519.SH", "000001.SZ"] }, options);
    finalizeExperiment(
      created.experiment_id,
      {
        path: created.path,
        date: created.date,
        status: "completed",
        research_quality_score: 55,
        promotion_decision: { decision: "hold", required_checks: ["raise_rqs"] }
      },
      options
    );
    updateHypothesisValidation(
      hypothesis_id,
      { experiment_id: created.experiment_id, research_quality_score: 55 },
      options
    );
    updateHypothesisStatus(hypothesis_id, "validated", {}, options);

    const review = buildHypothesisReview(hypothesis_id, options);
    assert.equal(review.hypothesis.hypothesis_id, hypothesis_id);
    assert.equal(review.validation.last_validation_id, created.experiment_id);
    assert.equal(review.recent_experiments.length, 1);
    assert.equal(review.recent_experiments[0].symbol_count, 2);
    assert.ok(review.next_steps.length > 0);
  });

  it("CLI list smoke uses default artifacts dir", () => {
    const list = spawnSync(process.execPath, [path.join(ROOT, "index.js"), "research-pipeline", "list"], {
      cwd: ROOT,
      encoding: "utf8"
    });
    assert.equal(list.status, 0, list.stderr || list.stdout);
  });

  it("batch promotion uses cross_section evidence not proxy gate", async () => {
    const { hypothesis_id } = registerHypothesis(
      { title: "batch xsec", family: "batch", factor_style: "scanner" },
      options
    );
    const bars1 = makeBars(120);
    const bars2 = makeBars(120, "2024-02");
    const manifest = await runResearchPipeline({
      hypothesis_id,
      symbols: ["600519.SH", "000001.SZ"],
      runner_mode: "validation_report",
      start_date: bars1[0].date,
      end_date: bars1[bars1.length - 1].date,
      barsSessions: {
        "600519.SH": makeSession("600519.SH", bars1),
        "000001.SZ": makeSession("000001.SZ", bars2)
      },
      artifacts_dir: tmpRoot
    });

    assert.ok(manifest.promotion_decision.gating_result.cross_section);
    assert.equal(manifest.promotion_evidence.cross_section.symbol_count, 2);
    assert.ok(manifest.promotion_evidence.batch_risk_overview);
    const exp = getExperiment(manifest.experiment_id, options);
    assert.ok(exp.validation_results.cross_section_summary);
    assert.equal(exp.validation_results.batch_gate, undefined);
  });

  it("buildCrossSectionEvidenceFromResults counts distributions", () => {
    const perSymbol = [
      {
        symbol: "600519.SH",
        research_quality_score: 72,
        gate: { accepted: true, hard_reject: false, soft_reject: false },
        bundle: {
          factor_diagnostics: { sample_size: 100 },
          rolling_ic: { usable: true, rank_ic_ir: 0.25 },
          robustness: { usable: true, verdict: "stable" },
          overfit: { usable: true, warning: null }
        }
      },
      {
        symbol: "000001.SZ",
        research_quality_score: 40,
        gate: { accepted: false, hard_reject: true, soft_reject: false },
        bundle: {
          factor_diagnostics: { sample_size: 10 },
          rolling_ic: { usable: true, rank_ic_ir: 0.05 },
          robustness: { usable: true, verdict: "unstable_sign" },
          overfit: { usable: true, warning: "train_much_stronger_than_test_abs_ic" }
        }
      }
    ];
    const cs = buildCrossSectionEvidenceFromResults(perSymbol, { regime_scope: ["trending_up"] }, {});
    assert.equal(cs.hard_reject_count, 1);
    assert.equal(cs.overfit_distribution.moderate, 1);
    assert.equal(cs.robustness_distribution.unstable, 1);
    assert.ok(cs.worst_symbols.hard_reject.includes("000001.SZ"));
  });

  it("evaluateBatchPromotion promotes when all symbols pass", () => {
    const perSymbol = ["A", "B", "C"].map((sym) => ({
      symbol: sym,
      ok: true,
      research_quality_score: 75,
      gate: { accepted: true, hard_reject: false, soft_reject: false },
      bundle: {
        factor_diagnostics: { sample_size: 100 },
        rolling_ic: { usable: true, rank_ic_ir: 0.3 },
        robustness: { usable: true, verdict: "stable" },
        overfit: { usable: true, warning: null }
      },
      symbol_promotion: { decision: "promote" }
    }));
    const aggregate = {
      symbol_count: 3,
      failed: 0,
      accepted_count: 3,
      hard_reject_count: 0,
      soft_reject_count: 0,
      research_quality_score: { mean: 75 }
    };
    const decision = evaluateBatchPromotion({
      hypothesis: {},
      aggregate_summary: aggregate,
      per_symbol_results: perSymbol,
      snapshot: { is_mock: false, degraded: false }
    });
    assert.equal(decision.decision, "promote");
    assert.ok(decision.gating_result.cross_section);
  });

  it("evaluateBatchPromotion rejects when hard reject present", () => {
    const perSymbol = [
      {
        symbol: "600519.SH",
        ok: true,
        research_quality_score: 75,
        gate: { accepted: true, hard_reject: false, soft_reject: false },
        bundle: { factor_diagnostics: { sample_size: 100 }, rolling_ic: { usable: true, rank_ic_ir: 0.3 } }
      },
      {
        symbol: "000001.SZ",
        ok: true,
        research_quality_score: 30,
        gate: { accepted: false, hard_reject: true, soft_reject: false },
        bundle: { factor_diagnostics: { sample_size: 10 } }
      }
    ];
    const decision = evaluateBatchPromotion({
      hypothesis: {},
      aggregate_summary: { symbol_count: 2, failed: 0, hard_reject_count: 1, accepted_count: 1 },
      per_symbol_results: perSymbol,
      snapshot: { is_mock: false, degraded: false }
    });
    assert.equal(decision.decision, "reject");
    assert.ok(decision.evidence_summary.batch_risk_overview.includes("hard_reject"));
  });

  it("classifyOverfitWarning and single-path moderate vs severe", () => {
    assert.equal(classifyOverfitWarning("ic_sign_flip_out_of_sample"), "severe");
    assert.equal(classifyOverfitWarning("train_much_stronger_than_test_abs_ic"), "moderate");

    const severe = evaluatePromotion({
      gate: { accepted: true, hard_reject: false, soft_reject: false },
      bundle: {
        factor_diagnostics: { sample_size: 100 },
        rolling_ic: { usable: true, rank_ic_ir: 0.25 },
        overfit: { usable: true, warning: "ic_sign_flip_out_of_sample" }
      },
      research_quality_score: { score: 72 },
      snapshot: { is_mock: false, degraded: false }
    });
    assert.equal(severe.decision, "reject");

    const moderate = evaluatePromotion({
      gate: { accepted: true, hard_reject: false, soft_reject: false },
      bundle: {
        factor_diagnostics: { sample_size: 100 },
        rolling_ic: { usable: true, rank_ic_ir: 0.25 },
        overfit: { usable: true, warning: "train_much_stronger_than_test_abs_ic" }
      },
      research_quality_score: { score: 72 },
      snapshot: { is_mock: false, degraded: false }
    });
    assert.equal(moderate.decision, "hold");
  });

  it("fingerprint_summary and diffReproducibilitySummary detect config changes", () => {
    const baseCfg = require("../config.json");
    const a = buildReproducibilityFingerprint({
      cfg: baseCfg,
      factorStyle: "scanner",
      runnerMode: "alpha_research",
      useCase: "alpha_research"
    });
    assert.ok(a.fingerprint_summary);
    assert.ok(a.fingerprint_summary.promotion_thresholds.min_research_quality_score != null);

    const cfg2 = {
      ...baseCfg,
      research_pipeline: {
        ...baseCfg.research_pipeline,
        promotion_gate: {
          ...baseCfg.research_pipeline.promotion_gate,
          min_research_quality_score: 99
        }
      }
    };
    const b = buildReproducibilityFingerprint({
      cfg: cfg2,
      factorStyle: "scanner",
      runnerMode: "alpha_research",
      useCase: "alpha_research"
    });
    const diff = diffReproducibilitySummary(a, b);
    assert.ok(diff.changed_keys.length > 0);
    assert.equal(diff.same_feature_set, true);
  });

  it("batch snapshot audit block covers all symbols", () => {
    const bars1 = makeBars(80);
    const bars2 = makeBars(80, "2024-02");
    const built = buildBatchDatasetSnapshot({
      symbols: ["600519.SH", "000001.SZ"],
      sessions: {
        "600519.SH": makeSession("600519.SH", bars1),
        "000001.SZ": makeSession("000001.SZ", bars2)
      },
      dateRange: { start_date: bars1[0].date, end_date: bars1[bars1.length - 1].date },
      options
    });
    assert.ok(built.record.audit);
    assert.equal(built.record.audit.per_symbol.length, 2);
    assert.equal(built.record.audit.batch, true);
    assert.ok(built.record.audit.reproducibility.fingerprint_summary);
  });

  it("buildHypothesisReview promote path recommends promote", () => {
    const { hypothesis_id } = registerHypothesis({ title: "promo review", family: "pr" }, options);
    updateHypothesisStatus(hypothesis_id, "validated", {}, options);
    const created = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
    finalizeExperiment(
      created.experiment_id,
      {
        path: created.path,
        date: created.date,
        status: "completed",
        promotion_decision: { decision: "promote", next_stage: "candidate" }
      },
      options
    );
    const review = buildHypothesisReview(hypothesis_id, options);
    assert.equal(review.recommended_action, "promote");
    assert.ok(review.lifecycle.stage_label);
    assert.ok(review.promotion_trend);
  });

  it("buildHypothesisReview hold path surfaces blockers and resolve_checks", () => {
    const { hypothesis_id } = registerHypothesis({ title: "hold review", family: "hr" }, options);
    updateHypothesisStatus(hypothesis_id, "validated", {}, options);
    const created = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
    finalizeExperiment(
      created.experiment_id,
      {
        path: created.path,
        date: created.date,
        status: "completed",
        promotion_decision: {
          decision: "hold",
          required_checks: ["raise_research_quality_score_above_65"],
          blocking_risks: []
        }
      },
      options
    );
    const review = buildHypothesisReview(hypothesis_id, options);
    assert.equal(review.recommended_action, "resolve_checks");
    assert.ok(review.recent_blockers.length >= 0);
    assert.ok(review.next_steps.some((s) => s.includes("Required checks") || s.includes("Resolve")));
  });

  it("buildHypothesisReview reject path recommends re_run", () => {
    const { hypothesis_id } = registerHypothesis({ title: "reject review", family: "rr" }, options);
    updateHypothesisStatus(hypothesis_id, "validated", {}, options);
    const created = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
    finalizeExperiment(
      created.experiment_id,
      {
        path: created.path,
        date: created.date,
        status: "completed",
        promotion_decision: { decision: "reject", blocking_risks: ["hard_reject"] }
      },
      options
    );
    const review = buildHypothesisReview(hypothesis_id, options);
    assert.equal(review.recommended_action, "re_run");
  });

  function setupCandidateWithPromoteExp(hypothesisId, experimentId, options) {
    updateHypothesisStatus(hypothesisId, "validated", {}, options);
    const created = createExperiment({ hypothesis_id: hypothesisId, symbols: ["600519.SH"] }, options);
    finalizeExperiment(
      created.experiment_id,
      {
        path: created.path,
        date: created.date,
        ...passingFinalizePayload({ rationale: "test promote" })
      },
      options
    );
    promoteHypothesis(hypothesisId, created.experiment_id, options);
    return created;
  }

  it("startIncubation transitions candidate to incubating_paper with artifacts", () => {
    const { hypothesis_id } = registerHypothesis({ title: "incubate me", family: "inc" }, options);
    const created = setupCandidateWithPromoteExp(hypothesis_id, null, options);
    const result = startIncubation(hypothesis_id, created.experiment_id, options);
    assert.ok(result.incubation_id);
    assert.equal(result.record.status, "running");
    assert.equal(result.transition.status, "incubating_paper");
    const loaded = getIncubation(hypothesis_id, options);
    assert.equal(loaded.source_experiment_id, created.experiment_id);
    const events = getLifecycleHistory(hypothesis_id, options);
    assert.ok(events.some((e) => e.evidence.type === "incubation_start"));
    const hyp = getHypothesis(hypothesis_id, options);
    assert.equal(hyp.status, "incubating_paper");
  });

  it("startIncubation rejects non-candidate status", () => {
    const { hypothesis_id } = registerHypothesis({ title: "bad inc", family: "bi" }, options);
    assert.throws(() => startIncubation(hypothesis_id, "EXP_FAKE", options));
  });

  it("buildIncubationReview returns execution and decay fields", () => {
    const { hypothesis_id } = registerHypothesis({ title: "inc review", family: "ir" }, options);
    const created = setupCandidateWithPromoteExp(hypothesis_id, null, options);
    startIncubation(hypothesis_id, created.experiment_id, options);
    const trades = [
      {
        timestamp: new Date().toISOString(),
        symbol: "600519.SH",
        action: "BUY",
        price: 100.05,
        close_price: 100,
        fee_total: 5,
        slippage_rate: 0.0005,
        volume: 50_000_000,
        owner: "AGENT",
        note: "SIMULATION ONLY / PAPER TRADE"
      }
    ];
    const review = buildIncubationReview(hypothesis_id, { ...options, trades });
    assert.equal(review.hypothesis_status, "incubating_paper");
    assert.ok(review.incubation);
    assert.ok(review.execution_review);
    assert.equal(review.execution_review.trade_count, 1);
    assert.ok(review.execution_review.signal_vs_execution_note);
    assert.ok(review.decay);
    assert.ok(review.recommended_action);
  });

  it("execution review attributes trades with drag and liquidity", () => {
    const attr = attributeTrade({
      symbol: "600519.SH",
      action: "BUY",
      price: 100.05,
      close_price: 100,
      fee_total: 5,
      slippage_rate: 0.0005,
      volume: 50_000_000,
      volume_usable: true
    });
    assert.equal(attr.symbol, "600519.SH");
    assert.equal(attr.liquidity_bucket, "medium");
    assert.ok(Number.isFinite(attr.realized_drag_proxy));
    assert.ok(attr.urgency_proxy);

    const built = buildExecutionReview(
      "HYP_TEST",
      { incubation_id: "INC_TEST", started_at: "2020-01-01", symbols: ["600519.SH"] },
      {
        ...options,
        trades: [
          {
            timestamp: "2024-01-15T10:00:00.000Z",
            symbol: "600519.SH",
            action: "SELL",
            price: 99.95,
            close_price: 100,
            fee_total: 6,
            slippage_rate: 0.0005
          }
        ]
      }
    );
    assert.ok(built.record.review_id);
    assert.equal(built.record.trades.length, 1);
    assert.ok(fs.existsSync(built.path));
  });

  it("decay review stable with promote history", () => {
    const { hypothesis_id } = registerHypothesis({ title: "decay stable", family: "ds" }, options);
    const e1 = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
    finalizeExperiment(
      e1.experiment_id,
      {
        path: e1.path,
        date: e1.date,
        status: "completed",
        research_quality_score: 70,
        promotion_decision: { decision: "promote" }
      },
      options
    );
    const assessment = assessDecay(hypothesis_id, options);
    assert.equal(assessment.status, "stable");
    const built = buildDecayReview(hypothesis_id, options);
    assert.equal(built.record.status, "stable");
    assert.equal(built.record.suggested_action, "continue");
  });

  it("decay review failed on consecutive rejects", () => {
    const { hypothesis_id } = registerHypothesis({ title: "decay fail", family: "df" }, options);
    for (let i = 0; i < 2; i += 1) {
      const e = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
      finalizeExperiment(
        e.experiment_id,
        {
          path: e.path,
          date: e.date,
          status: "completed",
          promotion_decision: { decision: "reject", blocking_risks: ["hard_reject"] }
        },
        options
      );
    }
    const built = buildDecayReview(hypothesis_id, options);
    assert.equal(built.record.status, "failed");
    assert.equal(built.record.suggested_action, "retire");
  });

  it("buildHypothesisReview integrates incubation decay and lifecycle", () => {
    const { hypothesis_id } = registerHypothesis({ title: "full review", family: "fr" }, options);
    const created = setupCandidateWithPromoteExp(hypothesis_id, null, options);
    startIncubation(hypothesis_id, created.experiment_id, options);
    buildDecayReview(hypothesis_id, options);
    const review = buildHypothesisReview(hypothesis_id, options);
    assert.ok(review.lifecycle_detail);
    assert.ok(review.incubation);
    assert.ok(review.decay);
    assert.ok(review.next_steps.some((s) => s.includes("incubation-review")));
  });

  it("retireHypothesis transitions incubating to retired with lifecycle event", () => {
    const { hypothesis_id } = registerHypothesis({ title: "retire me", family: "rm" }, options);
    const created = setupCandidateWithPromoteExp(hypothesis_id, null, options);
    startIncubation(hypothesis_id, created.experiment_id, options);
    const result = retireHypothesis(hypothesis_id, "test_retire", options);
    assert.equal(result.status, "retired");
    const events = getLifecycleHistory(hypothesis_id, options);
    assert.ok(events.some((e) => e.to_status === "retired"));
  });

  it("retireHypothesis rejects already retired hypothesis", () => {
    const { hypothesis_id } = registerHypothesis({ title: "no retire", family: "nr" }, options);
    retireHypothesis(hypothesis_id, "first", options);
    assert.throws(() => retireHypothesis(hypothesis_id, "again", options));
  });

  it("promoteHypothesis writes lifecycle event", () => {
    const { hypothesis_id } = registerHypothesis({ title: "promo lc", family: "pl" }, options);
    updateHypothesisStatus(hypothesis_id, "validated", {}, options);
    const created = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
    finalizeExperiment(
      created.experiment_id,
      {
        path: created.path,
        date: created.date,
        ...passingFinalizePayload()
      },
      options
    );
    const result = promoteHypothesis(hypothesis_id, created.experiment_id, options);
    assert.equal(result.status, "candidate");
    assert.ok(result.lifecycle_event);
    const events = getLifecycleHistory(hypothesis_id, options);
    assert.ok(events.some((e) => e.evidence.type === "promotion"));
  });

  it("buildHypothesisReview next_steps use positional run CLI not --symbol", () => {
    const { hypothesis_id } = registerHypothesis({ title: "cli steps", family: "cli" }, options);
    const review = buildHypothesisReview(hypothesis_id, options);
    const runStep = review.next_steps.find((s) => s.startsWith("Run:"));
    assert.ok(runStep);
    assert.doesNotMatch(runStep, /--symbol/);
    assert.ok(runStep.includes(`research-pipeline run ${hypothesis_id}`));
    assert.ok(runStep.includes("600519.SH"));
    assert.equal(formatRunCommand(hypothesis_id, "600519.SH"), `node index.js research-pipeline run ${hypothesis_id} 600519.SH`);
  });

  it("startIncubation rejects duplicate active incubation", () => {
    const { hypothesis_id } = registerHypothesis({ title: "dup inc", family: "di" }, options);
    const created = setupCandidateWithPromoteExp(hypothesis_id, null, options);
    startIncubation(hypothesis_id, created.experiment_id, options);
    assert.throws(
      () => startIncubation(hypothesis_id, created.experiment_id, options),
      /active incubation already exists/
    );
  });

  it("startIncubation restart archives prior active incubation", () => {
    const { hypothesis_id } = registerHypothesis({ title: "restart inc", family: "ri" }, options);
    const created = setupCandidateWithPromoteExp(hypothesis_id, null, options);
    const first = startIncubation(hypothesis_id, created.experiment_id, options);
    const second = startIncubation(hypothesis_id, created.experiment_id, { ...options, restart: true });
    assert.notEqual(first.incubation_id, second.incubation_id);
    assert.equal(getIncubation(hypothesis_id, options).incubation_id, second.incubation_id);
  });

  it("incubation review syncs hypothesis to degraded on decay failed", () => {
    const { hypothesis_id } = registerHypothesis({ title: "sync deg", family: "sd" }, options);
    const created = setupCandidateWithPromoteExp(hypothesis_id, null, options);
    startIncubation(hypothesis_id, created.experiment_id, options);
    for (let i = 0; i < 2; i += 1) {
      const e = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
      finalizeExperiment(
        e.experiment_id,
        {
          path: e.path,
          date: e.date,
          status: "completed",
          research_quality_score: 40,
          promotion_decision: { decision: "reject", blocking_risks: ["hard_reject"] }
        },
        options
      );
    }
    const assessment = assessDecay(hypothesis_id, options);
    assert.equal(assessment.status, "failed");
    const review = buildIncubationReview(hypothesis_id, {
      ...options,
      trades: [
        {
          timestamp: new Date().toISOString(),
          symbol: "600519.SH",
          owner: "AGENT",
          action: "BUY",
          price: 100,
          close_price: 100,
          fee_total: 1,
          note: "SIMULATION ONLY / PAPER TRADE"
        }
      ]
    });
    assert.equal(review.hypothesis_status, "degraded");
    assert.equal(review.incubation.status, "failed");
    assert.ok(review.lifecycle_transition);
  });

  it("execution review excludes non-agent trades and marks confidence", () => {
    const incubation = {
      incubation_id: "INC_X",
      hypothesis_id: "HYP_X",
      started_at: "2024-01-01T00:00:00.000Z",
      symbols: ["600519.SH"]
    };
    const verdictHuman = classifyTradeAttribution(
      { symbol: "600519.SH", timestamp: "2024-02-01T00:00:00.000Z", owner: "HUMAN" },
      incubation
    );
    assert.equal(verdictHuman.included, false);

    const verdictAgent = classifyTradeAttribution(
      {
        symbol: "600519.SH",
        timestamp: "2024-02-01T00:00:00.000Z",
        owner: "AGENT",
        note: "SIMULATION ONLY / PAPER TRADE"
      },
      incubation
    );
    assert.equal(verdictAgent.included, true);
    assert.equal(verdictAgent.attribution_confidence, "medium");

    const built = buildExecutionReview("HYP_X", incubation, {
      ...options,
      trades: [
        { symbol: "600519.SH", timestamp: "2024-02-01T00:00:00.000Z", owner: "AGENT", action: "BUY", price: 10, close_price: 10, fee_total: 1 },
        { symbol: "000001.SZ", timestamp: "2024-02-01T00:00:00.000Z", owner: "AGENT", action: "BUY", price: 10, close_price: 10, fee_total: 1 }
      ]
    });
    assert.equal(built.record.trade_count, 1);
    assert.equal(built.record.attribution_confidence, "medium");
  });

  it("decay review includes experiment and batch evidence", () => {
    const { hypothesis_id } = registerHypothesis({ title: "decay ev", family: "de" }, options);
    const e = createExperiment({ hypothesis_id, symbols: ["600519.SH", "000001.SZ"] }, options);
    finalizeExperiment(
      e.experiment_id,
      {
        path: e.path,
        date: e.date,
        status: "completed",
        research_quality_score: 72,
        promotion_decision: { decision: "promote" },
        aggregate_summary: { symbol_count: 2, pass_rate: 0.5, hard_reject_count: 1 },
        promotion_evidence: {
          cross_section: { pass_rate: 0.5, hard_reject_count: 1, symbol_count: 2 }
        }
      },
      options
    );
    const built = buildDecayReview(hypothesis_id, options);
    assert.ok(built.record.evidence.experiment_summaries.length >= 1);
    assert.ok(built.record.evidence.batch_evidence.length >= 1);
    assert.ok(built.record.evidence.promotion_trend != null);
  });

  it("startIncubation restart updates active_incubation_id meta", () => {
    const { hypothesis_id } = registerHypothesis({ title: "meta restart", family: "mr" }, options);
    const created = setupCandidateWithPromoteExp(hypothesis_id, null, options);
    const first = startIncubation(hypothesis_id, created.experiment_id, options);
    const second = startIncubation(hypothesis_id, created.experiment_id, { ...options, restart: true });
    const hyp = getHypothesis(hypothesis_id, options);
    assert.equal(hyp.active_incubation_id, second.incubation_id);
    assert.notEqual(hyp.active_incubation_id, first.incubation_id);
  });

  it("listExperiments sorts by completed_at descending", () => {
    const { hypothesis_id } = registerHypothesis({ title: "sort exp", family: "se" }, options);
    const e1 = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
    finalizeExperiment(
      e1.experiment_id,
      {
        path: e1.path,
        date: e1.date,
        status: "completed",
        completed_at: "2024-01-01T00:00:00.000Z"
      },
      options
    );
    const e2 = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
    finalizeExperiment(
      e2.experiment_id,
      {
        path: e2.path,
        date: e2.date,
        status: "completed",
        completed_at: "2024-06-01T00:00:00.000Z"
      },
      options
    );
    const { experiments } = listExperiments({ hypothesis_id }, options);
    assert.equal(experiments[0].experiment_id, e2.experiment_id);
    assert.equal(experiments[1].experiment_id, e1.experiment_id);
  });

  it("buildDecayReview apply_retire retires incubating hypothesis on failed decay", () => {
    const { hypothesis_id } = registerHypothesis({ title: "auto ret", family: "ar" }, options);
    const created = setupCandidateWithPromoteExp(hypothesis_id, null, options);
    startIncubation(hypothesis_id, created.experiment_id, options);
    for (let i = 0; i < 2; i += 1) {
      const e = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
      finalizeExperiment(
        e.experiment_id,
        {
          path: e.path,
          date: e.date,
          status: "completed",
          promotion_decision: { decision: "reject", blocking_risks: ["hard_reject"] }
        },
        options
      );
    }
    const built = buildDecayReview(hypothesis_id, { ...options, apply_retire: true });
    assert.equal(built.record.status, "failed");
    assert.ok(built.retire_transition);
    const hyp = getHypothesis(hypothesis_id, options);
    assert.equal(hyp.status, "retired");
    assert.equal(hyp.active_incubation_id, null);
  });

  it("buildIncubationReview apply_retire retires on failed decay", () => {
    const { hypothesis_id } = registerHypothesis({ title: "inc retire", family: "ir2" }, options);
    const created = setupCandidateWithPromoteExp(hypothesis_id, null, options);
    startIncubation(hypothesis_id, created.experiment_id, options);
    for (let i = 0; i < 2; i += 1) {
      const e = createExperiment({ hypothesis_id, symbol: "600519.SH" }, options);
      finalizeExperiment(
        e.experiment_id,
        {
          path: e.path,
          date: e.date,
          status: "completed",
          promotion_decision: { decision: "reject", blocking_risks: ["hard_reject"] }
        },
        options
      );
    }
    const review = buildIncubationReview(hypothesis_id, { ...options, apply_retire: true });
    assert.equal(review.decay.status, "failed");
    assert.ok(review.retire_transition);
    assert.equal(getHypothesis(hypothesis_id, options).status, "retired");
  });

  it("execution review uses high confidence when trade tags match incubation", () => {
    const incubation = {
      incubation_id: "INC_TAG",
      hypothesis_id: "HYP_TAG",
      started_at: "2024-01-01T00:00:00.000Z",
      symbols: ["600519.SH"]
    };
    const verdict = classifyTradeAttribution(
      {
        symbol: "600519.SH",
        timestamp: "2024-02-01T00:00:00.000Z",
        owner: "AGENT",
        hypothesis_id: "HYP_TAG",
        incubation_id: "INC_TAG",
        note: "SIMULATION ONLY / PAPER TRADE"
      },
      incubation
    );
    assert.equal(verdict.included, true);
    assert.equal(verdict.attribution_confidence, "high");
  });

  it("readTrades filters by hypothesis_id and incubation_id", () => {
    const { readTrades, appendTrade, JOURNAL_PATH } = require("../trade_journal");
    const backup = fs.existsSync(JOURNAL_PATH) ? fs.readFileSync(JOURNAL_PATH, "utf8") : null;
    try {
      if (fs.existsSync(JOURNAL_PATH)) fs.unlinkSync(JOURNAL_PATH);
      appendTrade({ symbol: "600519.SH", hypothesis_id: "HYP_A", incubation_id: "INC_A" });
      appendTrade({ symbol: "600519.SH", hypothesis_id: "HYP_B", incubation_id: "INC_B" });
      assert.equal(readTrades({ hypothesis_id: "HYP_A" }).length, 1);
      assert.equal(readTrades({ incubation_id: "INC_B" }).length, 1);
      assert.equal(readTrades({ hypothesis_id: "HYP_A", incubation_id: "INC_A" }).length, 1);
    } finally {
      if (backup != null) fs.writeFileSync(JOURNAL_PATH, backup, "utf8");
      else if (fs.existsSync(JOURNAL_PATH)) fs.unlinkSync(JOURNAL_PATH);
    }
  });

  it("buildHypothesisReview covers key lifecycle states", () => {
    const { hypothesis_id: candId } = registerHypothesis({ title: "cand", family: "st" }, options);
    const created = setupCandidateWithPromoteExp(candId, null, options);
    const candReview = buildHypothesisReview(candId, options);
    assert.equal(candReview.recommended_action, "incubate");
    assert.ok(candReview.next_steps.some((s) => s.includes("incubate")));

    const { hypothesis_id: retId } = registerHypothesis({ title: "ret", family: "st2" }, options);
    retireHypothesis(retId, "done", options);
    const retReview = buildHypothesisReview(retId, options);
    assert.equal(retReview.hypothesis.status, "retired");
    assert.equal(retReview.status_coherence.hypothesis_status, "retired");
    assert.equal(retReview.recommended_action, "pause");

    const { hypothesis_id: degId } = registerHypothesis({ title: "deg", family: "st3" }, options);
    updateHypothesisStatus(degId, "validated", {}, options);
    updateHypothesisStatus(degId, "candidate", {}, options);
    updateHypothesisStatus(degId, "incubating_paper", {}, options);
    updateHypothesisStatus(degId, "degraded", {}, options);
    const degReview = buildHypothesisReview(degId, options);
    assert.equal(degReview.hypothesis.status, "degraded");
    assert.ok(degReview.next_steps.some((s) => s.includes("retire") || s.includes("Re-run")));
  });
});
