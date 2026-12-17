/**
 * Paper incubation tracking after hypothesis promotion to candidate.
 */
const fs = require("fs");
const path = require("path");
const {
  resolveArtifactsRoot,
  atomicWriteJson,
  readJsonFile,
  newId
} = require("./artifact_store");
const { getHypothesis, updateHypothesisMeta } = require("./hypothesis_registry");
const { getExperiment } = require("./experiment_registry");
const {
  transitionHypothesis,
  recordLifecycleNote,
  applyDecayRetireIfEligible
} = require("./lifecycle_manager");
const {
  setPaperTradeContext,
  clearPaperTradeContext,
  syncPaperTradeContextFromIncubation
} = require("../paper_trade_context");
const { buildExecutionReview, getLatestExecutionReview } = require("./execution_review");
const { buildDecayReview, getLatestDecayReview } = require("./decay_monitor");

const ACTIVE_INCUBATION_STATUSES = new Set(["running", "paused"]);

function incubationPath(hypothesisId, options = {}) {
  return path.join(resolveArtifactsRoot(options), "incubations", `${hypothesisId}.json`);
}

function archivedIncubationPath(hypothesisId, incubationId, options = {}) {
  return path.join(resolveArtifactsRoot(options), "incubations", `${hypothesisId}.${incubationId}.archived.json`);
}

function getIncubation(hypothesisId, options = {}) {
  return readJsonFile(incubationPath(hypothesisId, options), null);
}

function saveIncubation(record, options = {}) {
  atomicWriteJson(incubationPath(record.hypothesis_id, options), record);
  return record;
}

function isActiveIncubation(record) {
  return record && ACTIVE_INCUBATION_STATUSES.has(record.status);
}

function archiveIncubation(record, options = {}) {
  const archived = {
    ...record,
    status: "superseded",
    superseded_at: new Date().toISOString()
  };
  atomicWriteJson(archivedIncubationPath(record.hypothesis_id, record.incubation_id, options), archived);
  return archived;
}

function listIncubations(filters = {}, options = {}) {
  const root = path.join(resolveArtifactsRoot(options), "incubations");
  if (!fs.existsSync(root)) return { incubations: [], total: 0 };
  const rows = [];
  for (const file of fs.readdirSync(root).filter((f) => f.endsWith(".json") && !f.includes(".archived."))) {
    const rec = readJsonFile(path.join(root, file), null);
    if (!rec) continue;
    if (filters.hypothesis_id && rec.hypothesis_id !== filters.hypothesis_id) continue;
    if (filters.status && rec.status !== filters.status) continue;
    rows.push(rec);
  }
  return { incubations: rows, total: rows.length };
}

function syncHypothesisLifecycleFromReview(
  hypothesisId,
  { incubation, decaySnapshot, recommended_action, execReview },
  options = {}
) {
  if (options.apply_lifecycle === false) return null;

  const hypothesis = getHypothesis(hypothesisId, options);
  if (!hypothesis || hypothesis.status !== "incubating_paper") return null;

  let targetStatus = null;
  let evidence = {
    incubation_id: incubation.incubation_id,
    decay_review_id: decaySnapshot?.review_id || null,
    execution_review_id: execReview?.review_id || null
  };

  if (recommended_action === "approve_shadow_candidate") {
    targetStatus = "approved_shadow";
    evidence.type = "incubation_approved_shadow";
    incubation.status = "completed";
  } else if (decaySnapshot?.status === "failed" || recommended_action === "retire") {
    targetStatus = "degraded";
    evidence.type = "decay_failed";
    incubation.status = "failed";
  } else if (
    decaySnapshot?.suggested_action === "pause" ||
    recommended_action === "pause" ||
    incubation.status === "paused"
  ) {
    targetStatus = "degraded";
    evidence.type = "incubation_pause";
    incubation.status = "paused";
  }

  if (!targetStatus || targetStatus === hypothesis.status) return null;

  const transition = transitionHypothesis(hypothesisId, targetStatus, evidence, options);
  return transition;
}

function startIncubation(hypothesisId, experimentId, options = {}) {
  const hypothesis = getHypothesis(hypothesisId, options);
  if (!hypothesis) throw new Error(`hypothesis not found: ${hypothesisId}`);

  const existing = getIncubation(hypothesisId, options);
  if (isActiveIncubation(existing)) {
    if (options.restart !== true) {
      throw new Error(
        `active incubation already exists (${existing.incubation_id}, status=${existing.status}); pass restart:true to supersede`
      );
    }
    archiveIncubation(existing, options);
  }

  const restarting =
    options.restart === true &&
    (hypothesis.status === "incubating_paper" || hypothesis.status === "candidate");

  if (hypothesis.status !== "candidate" && !restarting) {
    throw new Error(`incubation requires candidate status, got ${hypothesis.status}`);
  }

  const experiment = getExperiment(experimentId, options);
  if (!experiment) throw new Error(`experiment not found: ${experimentId}`);
  if (experiment.hypothesis_id !== hypothesisId) {
    throw new Error(`experiment ${experimentId} does not belong to hypothesis ${hypothesisId}`);
  }
  if (experiment.status !== "completed") {
    throw new Error(`experiment ${experimentId} is not completed`);
  }

  const promotion = experiment.promotion_decision || {};
  if (promotion.decision !== "promote") {
    throw new Error(`incubation requires promote decision, got ${promotion.decision || "unknown"}`);
  }

  const symbols = Array.isArray(experiment.symbols) && experiment.symbols.length
    ? experiment.symbols.map((s) => String(s).toUpperCase())
    : experiment.symbol
      ? [String(experiment.symbol).toUpperCase()]
      : [];

  const incubation_id = newId("INC");
  const record = {
    incubation_id,
    hypothesis_id: hypothesisId,
    source_experiment_id: experimentId,
    status: "running",
    started_at: new Date().toISOString(),
    symbols,
    expected_holding_horizon_days: Number(
      hypothesis.holding_horizon_days ?? options.expected_holding_horizon_days ?? 5
    ),
    incubation_notes: options.incubation_notes != null ? String(options.incubation_notes) : null,
    latest_review_summary: null,
    last_execution_review_id: null,
    last_decay_review_id: null,
    source_experiment_summary: {
      research_quality_score: experiment.research_quality_score,
      promotion_rationale: promotion.rationale || null,
      config_hash: experiment.config_hash || null
    }
  };

  saveIncubation(record, options);
  setPaperTradeContext({
    hypothesis_id: hypothesisId,
    incubation_id,
    symbols,
    started_at: record.started_at
  });

  let transition;
  if (restarting && hypothesis.status === "incubating_paper") {
    recordLifecycleNote(
      hypothesisId,
      {
        type: "incubation_restart",
        incubation_id,
        experiment_id: experimentId,
        previous_incubation_id: existing?.incubation_id || null
      },
      options
    );
    updateHypothesisMeta(hypothesisId, { active_incubation_id: incubation_id }, options);
    transition = {
      hypothesis_id: hypothesisId,
      previous_status: hypothesis.status,
      status: hypothesis.status,
      event: {
        event_id: null,
        evidence: { type: "incubation_restart", incubation_id, experiment_id: experimentId }
      }
    };
  } else {
    transition = transitionHypothesis(
      hypothesisId,
      "incubating_paper",
      {
        type: "incubation_start",
        experiment_id: experimentId,
        incubation_id
      },
      options
    );
  }

  return {
    incubation_id,
    record,
    transition
  };
}

function buildIncubationReview(hypothesisId, options = {}) {
  const hypothesis = getHypothesis(hypothesisId, options);
  if (!hypothesis) throw new Error(`hypothesis not found: ${hypothesisId}`);

  const incubation = getIncubation(hypothesisId, options);
  if (!incubation) {
    throw new Error(`no incubation record for hypothesis ${hypothesisId}`);
  }

  const execBuilt = buildExecutionReview(hypothesisId, incubation, options);
  incubation.last_execution_review_id = execBuilt.review_id;

  let decaySnapshot = getLatestDecayReview(hypothesisId, options);
  if (options.include_decay !== false) {
    const decayBuilt = buildDecayReview(hypothesisId, {
      ...options,
      apply_retire: false,
      execution_review: execBuilt.record
    });
    decaySnapshot = decayBuilt.record;
    incubation.last_decay_review_id = decayBuilt.review_id;
  }

  const summary = execBuilt.record;
  incubation.latest_review_summary = {
    assessed_at: new Date().toISOString(),
    trade_count: summary.trade_count,
    mean_drag_bps: summary.mean_drag_bps,
    attribution_confidence: summary.attribution_confidence,
    signal_vs_execution_note: summary.signal_vs_execution_note,
    decay_status: decaySnapshot?.status || null,
    decay_suggested_action: decaySnapshot?.suggested_action || null
  };

  if (decaySnapshot?.status === "failed" && incubation.status === "running") {
    incubation.status = "failed";
  } else if (decaySnapshot?.suggested_action === "pause" && incubation.status === "running") {
    incubation.status = "paused";
  }

  let recommended_action = "continue";
  if (decaySnapshot?.status === "failed") recommended_action = "retire";
  else if (decaySnapshot?.status === "degrading") recommended_action = "rerun";
  else if (decaySnapshot?.suggested_action === "pause") recommended_action = "pause";
  else if (summary.trade_count >= 5 && summary.mean_drag_bps != null && Math.abs(summary.mean_drag_bps) < 5) {
    recommended_action = "approve_shadow_candidate";
  }

  saveIncubation(incubation, options);
  syncPaperTradeContextFromIncubation(incubation);

  const lifecycle_transition = syncHypothesisLifecycleFromReview(
    hypothesisId,
    {
      incubation,
      decaySnapshot,
      recommended_action,
      execReview: execBuilt.record
    },
    options
  );

  if (lifecycle_transition) {
    saveIncubation(incubation, options);
  }

  const sourceExp = getExperiment(incubation.source_experiment_id, options);
  let refreshedHypothesis = getHypothesis(hypothesisId, options);

  const retire_transition = applyDecayRetireIfEligible(hypothesisId, decaySnapshot, options);
  if (retire_transition) {
    clearPaperTradeContext();
    refreshedHypothesis = getHypothesis(hypothesisId, options);
  }

  return {
    banner: "BACKTEST / RESEARCH ONLY",
    hypothesis_id: hypothesisId,
    hypothesis_status: refreshedHypothesis?.status || hypothesis.status,
    incubation,
    source_experiment: sourceExp
      ? {
          experiment_id: sourceExp.experiment_id,
          research_quality_score: sourceExp.research_quality_score,
          promotion_decision: sourceExp.promotion_decision?.decision || null,
          symbols: sourceExp.symbols || (sourceExp.symbol ? [sourceExp.symbol] : [])
        }
      : null,
    execution_review: execBuilt.record,
    decay: decaySnapshot,
    recommended_action,
    lifecycle_transition,
    retire_transition
  };
}

module.exports = {
  ACTIVE_INCUBATION_STATUSES,
  getIncubation,
  listIncubations,
  isActiveIncubation,
  startIncubation,
  buildIncubationReview,
  syncHypothesisLifecycleFromReview,
  getLatestExecutionReview
};
