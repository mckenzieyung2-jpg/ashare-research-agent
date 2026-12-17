/**
 * Research pipeline runner — orchestrates existing research kernels (blueprint §5.3 / §6.2).
 */
const config = require("../config.json");
const { resolveAlphaResearchWindow } = require("../data_provider");
const { loadBarsSession } = require("../research/bars_session");
const { runAlphaResearchReport } = require("../research/alpha_research_runner");
const { buildResearchValidationReport } = require("../research/research_validation_report");
const { computeResearchQualityScore } = require("../research/research_quality_score");
const { buildReproducibilityFingerprint } = require("./artifact_store");
const { getHypothesis, updateHypothesisValidation } = require("./hypothesis_registry");
const {
  createExperiment,
  finalizeExperiment,
  summarizeBundle,
  summarizeGate
} = require("./experiment_registry");
const { buildDatasetSnapshot, buildBatchDatasetSnapshot } = require("./dataset_snapshot");
const { buildEvidenceBundle, buildCommitteeSummary } = require("./evidence_contracts");
const {
  buildRunSignature,
  createCheckpoint,
  recordStage,
  successfulStage,
  findCompletedExperiment,
  updateCheckpoint,
  getCheckpoint
} = require("./run_checkpoint");
const {
  evaluatePromotion,
  buildCrossSectionEvidenceFromResults,
  buildBatchRiskOverview
} = require("./promotion_gate");

function resolveRunnerMode(options = {}) {
  return (
    options.runner_mode ||
    options.runnerMode ||
    config.research_pipeline?.default_runner_mode ||
    "alpha_research"
  );
}

function buildConfigHash(cfg = {}, meta = {}) {
  return buildReproducibilityFingerprint({
    cfg,
    factorStyle: meta.factorStyle,
    runnerMode: meta.runnerMode,
    useCase: meta.useCase
  }).config_hash;
}

function resolvePipelineSymbols(options = {}, hypothesis = {}) {
  if (Array.isArray(options.symbols) && options.symbols.length) {
    return options.symbols.map((s) => String(s).toUpperCase());
  }
  if (options.symbol) return [String(options.symbol).toUpperCase()];
  const limit = Number(options.symbol_limit ?? options.max_symbols ?? 1) || 1;
  const defaults = (config.default_symbols || []).slice(0, Math.max(1, limit));
  if (defaults.length) return defaults.map((s) => String(s).toUpperCase());
  return ["600519.SH"];
}

function extractKernelOutputs(report = {}, runnerMode) {
  if (runnerMode === "validation_report") {
    const gate = report.factor_acceptance || {};
    const bundle = {
      factor_diagnostics: report.sample_adequacy
        ? {
            sample_size: report.sample_adequacy.sample_size,
            usable: report.sample_adequacy.usable
          }
        : null,
      rolling_ic: report.ic_stability || null,
      decay: report.decay_stability || null,
      overfit: report.train_test_divergence || null,
      robustness: null,
      regime_stratified: report.regime_dependency || null
    };
    return { gate, bundle, dataQuality: null };
  }

  const gate = report.factor_acceptance || {};
  const bundle = report.alpha_research_bundle || report.bundle || {};
  return {
    gate,
    bundle,
    dataQuality: report.data_quality || null
  };
}

async function runSymbolResearch({
  symbol,
  dr,
  runnerMode,
  factorStyle,
  forwardHorizon,
  cfg,
  hypothesis,
  options = {}
}) {
  const useCase = String(cfg.alpha_research?.data_source_use_case || "alpha_research").trim() || "alpha_research";
  const barsSessions = options.barsSessions || {};
  const session =
    options.barsSession && !barsSessions[symbol]
      ? options.barsSession
      : barsSessions[symbol] ||
        barsSessions[String(symbol).toUpperCase()] ||
        (await loadBarsSession({
          symbol,
          startDate: dr.startDate,
          endDate: dr.endDate,
          useCase
        }));

  let report;
  if (runnerMode === "validation_report") {
    report = buildResearchValidationReport({
      symbol,
      bars: session.bars,
      data_quality: session.quality,
      factor_style: factorStyle,
      forward_horizon: forwardHorizon,
      config: cfg.alpha_research || {}
    });
  } else {
    report = await runAlphaResearchReport(symbol, {
      dateRange: dr,
      factorStyle,
      config: cfg.alpha_research || {},
      barsSession: session,
      ...(options.alpha_research || {})
    });
    if (!report.ok && !report.partial_result && !report.early_stop) {
      throw new Error(report.error || `alpha_research failed for ${symbol}`);
    }
  }

  const { gate, bundle, dataQuality } = extractKernelOutputs(report, runnerMode);
  const rqsResult = computeResearchQualityScore(
    bundle,
    gate,
    dataQuality || session.quality || report.data_quality
  );

  const symbolPromotion = evaluatePromotion(
    {
      hypothesis,
      gate,
      bundle,
      research_quality_score: rqsResult,
      snapshot: {
        is_mock: session.quality?.is_mock === true || session.is_mock === true,
        degraded: session.quality?.degraded === true || session.degraded === true,
        mock_fallback_blocked: session.quality?.mock_fallback_blocked === true
      }
    },
    options
  );

  return {
    symbol,
    ok: true,
    session,
    gate,
    bundle,
    research_quality_score: rqsResult.score,
    research_quality_components: rqsResult.components,
    bundle_summary: summarizeBundle(bundle),
    gate_summary: summarizeGate(gate),
    symbol_promotion: symbolPromotion,
    partial_result: report.partial_result === true || report.early_stop === true,
    early_stop_reason: report.early_stop_reason || null
  };
}

function buildAggregateSummary(perSymbolResults = [], hypothesis = {}, cfg = {}) {
  const crossSection = buildCrossSectionEvidenceFromResults(perSymbolResults, hypothesis, cfg);
  const completed = perSymbolResults.filter((p) => p.ok !== false).length;
  const failed = perSymbolResults.length - completed;
  const promotion_counts = { promote: 0, hold: 0, reject: 0 };

  for (const row of perSymbolResults) {
    const d = row.symbol_promotion?.decision;
    if (d && promotion_counts[d] != null) promotion_counts[d] += 1;
  }

  return {
    symbol_count: perSymbolResults.length,
    completed,
    failed,
    pass_rate: crossSection.pass_rate,
    research_quality_score: crossSection.research_quality_score,
    accepted_count: crossSection.accepted_count,
    hard_reject_count: crossSection.hard_reject_count,
    soft_reject_count: crossSection.soft_reject_count,
    gate_distribution: crossSection.gate_distribution,
    regime_fit_distribution: crossSection.regime_fit_distribution,
    rolling_ic_distribution: crossSection.rolling_ic_distribution,
    robustness_distribution: crossSection.robustness_distribution,
    overfit_distribution: crossSection.overfit_distribution,
    sample_adequacy_distribution: crossSection.sample_adequacy_distribution,
    promotion_counts,
    worst_symbols: crossSection.worst_symbols
  };
}

function buildPromotionEvidence(perSymbolResults, aggregateSummary, snapshotRecord, crossSectionEvidence) {
  const batchRiskOverview = buildBatchRiskOverview(crossSectionEvidence, perSymbolResults);
  return {
    aggregate: aggregateSummary,
    cross_section: crossSectionEvidence,
    batch_risk_overview: batchRiskOverview,
    per_symbol: perSymbolResults.map((p) => ({
      symbol: p.symbol,
      research_quality_score: p.research_quality_score,
      gate_summary: p.gate_summary,
      symbol_promotion: p.symbol_promotion
    })),
    snapshot: {
      snapshot_id: snapshotRecord?.snapshot_id || null,
      symbol_count: snapshotRecord?.symbol_count ?? aggregateSummary.symbol_count,
      is_mock: snapshotRecord?.is_mock === true,
      degraded: snapshotRecord?.degraded === true
    }
  };
}

async function runResearchPipeline(options = {}) {
  const hypothesisId = options.hypothesis_id || options.hypothesisId;
  if (!hypothesisId) throw new Error("hypothesis_id is required");

  const hypothesis = getHypothesis(hypothesisId, options);
  if (!hypothesis) throw new Error(`hypothesis not found: ${hypothesisId}`);
  if (hypothesis.status === "retired") {
    throw new Error(`hypothesis is retired: ${hypothesisId}`);
  }

  const symbols = resolvePipelineSymbols(options, hypothesis);
  const runnerMode = resolveRunnerMode(options);
  const factorStyle = String(options.factor_style || hypothesis.factor_style || "scanner").toLowerCase();
  const forwardHorizon = Number(
    options.forward_horizon || hypothesis.holding_horizon_days || config.alpha_research?.forward_horizon || 5
  );
  const dr = resolveAlphaResearchWindow(options.start_date || options.startDate, options.end_date || options.endDate);
  const cfg = { ...config, ...(options.config || {}) };
  const useCase = String(cfg.alpha_research?.data_source_use_case || "alpha_research").trim() || "alpha_research";
  const reproducibility = buildReproducibilityFingerprint({
    cfg,
    factorStyle,
    runnerMode,
    useCase
  });

  // Freeze the PIT/data snapshot before the evidence fan-out. This makes the
  // run signature content-bound and prevents parallel lanes from observing
  // different provider states.
  const suppliedSessions = options.barsSessions || {};
  const sessionSettled = await Promise.allSettled(symbols.map(async (symbol) => {
    if (suppliedSessions[symbol]) return [symbol, suppliedSessions[symbol]];
    if (options.barsSession && symbols.length === 1) return [symbol, options.barsSession];
    return [symbol, await loadBarsSession({ symbol, startDate: dr.startDate, endDate: dr.endDate, useCase })];
  }));
  const sessions = {};
  const sessionErrors = {};
  sessionSettled.forEach((result, index) => {
    const symbol = symbols[index];
    if (result.status === "fulfilled") sessions[symbol] = result.value[1];
    else sessionErrors[symbol] = result.reason?.message || String(result.reason);
  });

  let snapshotBuilt;
  if (symbols.length === 1 && sessions[symbols[0]]) {
    snapshotBuilt = buildDatasetSnapshot({ symbol: symbols[0], barsSession: sessions[symbols[0]], config: cfg, runnerMode, factorStyle, options: { ...options, reproducibility } });
  } else {
    snapshotBuilt = buildBatchDatasetSnapshot({ symbols, sessions, config: cfg, runnerMode, factorStyle, dateRange: { start_date: dr.startDate, end_date: dr.endDate }, options: { ...options, reproducibility } });
  }

  const runSignature = buildRunSignature({
    hypothesis_id: hypothesisId,
    symbols,
    date_range: { start_date: dr.startDate, end_date: dr.endDate },
    pit_snapshot_id: snapshotBuilt.snapshot_id,
    config_hash: reproducibility.config_hash,
    feature_set_version: reproducibility.feature_set_version,
    strategy: options.strategy || null,
    parameter_hash: options.parameter_hash || null,
    portfolio_fingerprint: options.portfolio_fingerprint || null,
    cost_semantics: options.cost_semantics || cfg.backtest?.costs || null,
    execution_semantics: options.execution_semantics || "A_SHARE_T_SIGNAL_T1_EXECUTION"
  });
  const completed = findCompletedExperiment(runSignature, options);
  if (completed?.result_manifest) return { ...completed.result_manifest, reused: true, resumed: true };

  const created = createExperiment(
    {
      hypothesis_id: hypothesisId,
      symbol: symbols.length === 1 ? symbols[0] : null,
      symbols,
      factor_style: factorStyle,
      config_hash: reproducibility.config_hash,
      feature_set_version: reproducibility.feature_set_version,
      reproducibility,
      date_range: { start_date: dr.startDate, end_date: dr.endDate },
      runner_mode: runnerMode,
      run_signature: runSignature
    },
    options
  );
  const checkpoint = createCheckpoint({ run_signature: runSignature, experiment_id: created.experiment_id }, options);
  recordStage(runSignature, "pit_snapshot", {
    status: "succeeded",
    artifact_hash: snapshotBuilt.snapshot_id,
    result: { snapshot_id: snapshotBuilt.snapshot_id }
  }, options);

  try {
    // Independent symbol lanes fan out in parallel. A successful checkpoint is
    // reused on resume; failed lanes alone are retried.
    const settledRows = await Promise.all(symbols.map(async (sym) => {
      const stageName = `alpha:${sym}`;
      const prior = successfulStage(runSignature, stageName, options);
      if (prior?.result) return prior.result;
      if (sessionErrors[sym]) {
        const failed = { symbol: sym, ok: false, error: sessionErrors[sym], research_quality_score: null, gate: { hard_reject: true, accepted: false }, symbol_promotion: { decision: "reject", blocking_risks: [sessionErrors[sym]] } };
        recordStage(runSignature, stageName, { status: "failed", error: sessionErrors[sym], result: failed }, options);
        return failed;
      }
      try {
        const row = await runSymbolResearch({
          symbol: sym,
          dr,
          runnerMode,
          factorStyle,
          forwardHorizon,
          cfg,
          hypothesis,
          options: { ...options, barsSessions: sessions }
        });
        const checkpointRow = { ...row, session: undefined };
        recordStage(runSignature, stageName, { status: "succeeded", result: checkpointRow }, options);
        return row;
      } catch (err) {
        const failed = {
          symbol: sym,
          ok: false,
          error: err.message || String(err),
          research_quality_score: null,
          gate: { hard_reject: true, accepted: false },
          symbol_promotion: { decision: "reject", blocking_risks: [err.message || "symbol_run_failed"] }
        };
        recordStage(runSignature, stageName, { status: "failed", error: failed.error, result: failed }, options);
        return failed;
      }
    }));
    const perSymbolResults = settledRows;

    const aggregateSummary = buildAggregateSummary(perSymbolResults, hypothesis, cfg);
    const crossSectionEvidence = buildCrossSectionEvidenceFromResults(perSymbolResults, hypothesis, cfg);

    const promotionEvidence = buildPromotionEvidence(
      perSymbolResults,
      aggregateSummary,
      snapshotBuilt.record,
      crossSectionEvidence
    );

    const meanRqs = aggregateSummary.research_quality_score?.mean;

    const promotionDecision = evaluatePromotion(
      {
        hypothesis,
        snapshot: snapshotBuilt.record,
        aggregate_summary: aggregateSummary,
        cross_section_evidence: crossSectionEvidence,
        per_symbol_results: perSymbolResults,
        promotion_evidence: promotionEvidence
      },
      options
    );

    const validationResults = {
      cross_section_summary: crossSectionEvidence,
      per_symbol_gates: perSymbolResults.map((p) => ({
        symbol: p.symbol,
        gate: p.gate_summary || summarizeGate(p.gate)
      })),
      research_quality_components: perSymbolResults[0]?.research_quality_components || null,
      runner_mode: runnerMode,
      aggregate_summary: aggregateSummary,
      partial_result: perSymbolResults.some((p) => p.partial_result),
      early_stop_reasons: perSymbolResults.map((p) => p.early_stop_reason).filter(Boolean)
    };

    const snapshotQuality = snapshotBuilt.record.quality_summary || {};
    const alphaFailed = aggregateSummary.completed === 0;
    const evidenceInputs = {
      pit_snapshot: { schema: "research.dataset_snapshot.v1", payload: snapshotBuilt.record, status: snapshotBuilt.record.degraded ? "degraded" : "succeeded", source: snapshotBuilt.record.source || "mixed", as_of: dr.endDate, quality: snapshotQuality },
      data_health: { schema: "research.data_health_summary.v1", payload: snapshotBuilt.record.audit, status: snapshotBuilt.record.is_mock ? "failed" : snapshotBuilt.record.degraded ? "degraded" : "succeeded", source: snapshotBuilt.record.source || "mixed", as_of: dr.endDate, quality: snapshotQuality, missing_reason: snapshotBuilt.record.is_mock ? "mock_data_forbidden" : null },
      alpha: { schema: "research.alpha_pipeline_result.v1", payload: { aggregate_summary: aggregateSummary, per_symbol: perSymbolResults.map((p) => ({ symbol: p.symbol, ok: p.ok !== false, gate: p.gate_summary, bundle: p.bundle_summary })) }, status: alphaFailed ? "failed" : aggregateSummary.failed ? "degraded" : "succeeded", source: "gabriella.alpha_research", as_of: dr.endDate },
      ...(options.evidence_inputs || {})
    };
    const evidenceBundleStored = buildEvidenceBundle({ experiment_id: created.experiment_id, hypothesis_id: hypothesisId, run_signature: runSignature, symbols, date_range: { start_date: dr.startDate, end_date: dr.endDate }, evidence: evidenceInputs }, options);
    const committeeSummary = buildCommitteeSummary(evidenceBundleStored.record, options.committee_summary || null);
    recordStage(runSignature, "evidence_bundle", { status: "succeeded", artifact_hash: evidenceBundleStored.record.bundle_hash, result: { bundle_hash: evidenceBundleStored.record.bundle_hash } }, options);
    recordStage(runSignature, "committee_summary", { status: "succeeded", result: committeeSummary }, options);

    const resultManifest = {
      ok: aggregateSummary.failed < symbols.length,
      banner: "BACKTEST / RESEARCH ONLY",
      simulation_only: true,
      shadow_only: true,
      experiment_id: created.experiment_id,
      hypothesis_id: hypothesisId,
      run_signature: runSignature,
      dataset_snapshot_id: snapshotBuilt.snapshot_id,
      config_hash: reproducibility.config_hash,
      feature_set_version: reproducibility.feature_set_version,
      reproducibility,
      per_symbol_results: perSymbolResults.map((p) => ({ symbol: p.symbol, ok: p.ok !== false, error: p.error || null, research_quality_score: p.research_quality_score, research_quality_components: p.research_quality_components, gate_summary: p.gate_summary, bundle_summary: p.bundle_summary, symbol_promotion: p.symbol_promotion, partial_result: p.partial_result === true, early_stop_reason: p.early_stop_reason || null })),
      aggregate_summary: aggregateSummary,
      promotion_evidence: promotionEvidence,
      research_quality_score: meanRqs,
      promotion_decision: promotionDecision,
      promotion_ready: promotionDecision.decision === "promote",
      factor_acceptance: symbols.length === 1 ? perSymbolResults[0]?.gate : null,
      runner_mode: runnerMode,
      symbols,
      symbol: symbols.length === 1 ? symbols[0] : null,
      date_range: { start_date: dr.startDate, end_date: dr.endDate },
      evidence_bundle: evidenceBundleStored.record,
      committee_summary: committeeSummary,
      checkpoint: { ...(getCheckpoint(runSignature, options) || {}), status: "completed" }
    };

    const finalized = finalizeExperiment(
      created.experiment_id,
      {
        path: created.path,
        date: created.date,
        status: aggregateSummary.failed === symbols.length ? "failed" : "completed",
        dataset_snapshot_id: snapshotBuilt.snapshot_id,
        config_hash: reproducibility.config_hash,
        feature_set_version: reproducibility.feature_set_version,
        reproducibility,
        per_symbol_results: perSymbolResults.map((p) => ({
          symbol: p.symbol,
          ok: p.ok !== false,
          error: p.error || null,
          research_quality_score: p.research_quality_score,
          gate_summary: p.gate_summary,
          bundle_summary: p.bundle_summary,
          symbol_promotion: p.symbol_promotion
        })),
        aggregate_summary: aggregateSummary,
        promotion_evidence: promotionEvidence,
        validation_results: validationResults,
        research_quality_score: meanRqs,
        promotion_decision: promotionDecision,
        run_signature: runSignature,
        evidence_bundle: evidenceBundleStored.record,
        committee_summary: committeeSummary,
        result_manifest: resultManifest
      },
      options
    );

    updateHypothesisValidation(
      hypothesisId,
      {
        experiment_id: created.experiment_id,
        research_quality_score: meanRqs
      },
      options
    );

    if (hypothesis.status === "draft" && promotionDecision.decision !== "reject") {
      try {
        const { updateHypothesisStatus } = require("./hypothesis_registry");
        updateHypothesisStatus(hypothesisId, "validated", {}, options);
      } catch (_) {
        /* optional auto-transition */
      }
    }

    updateCheckpoint(runSignature, { status: "completed", experiment_id: created.experiment_id }, options);
    return { ...resultManifest, artifact_path: finalized.path, resumed: checkpoint.resumed };
  } catch (err) {
    finalizeExperiment(
      created.experiment_id,
      {
        path: created.path,
        date: created.date,
        status: "failed",
        error: err.message || String(err)
      },
      options
    );
    updateCheckpoint(runSignature, { status: "failed", error: err.message || String(err) }, options);
    throw err;
  }
}

module.exports = {
  resolveRunnerMode,
  resolvePipelineSymbols,
  buildConfigHash,
  runSymbolResearch,
  buildAggregateSummary,
  buildPromotionEvidence,
  runResearchPipeline
};
