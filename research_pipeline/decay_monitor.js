/**
 * Lightweight decay / drift monitor for hypothesis lifecycle.
 */
const fs = require("fs");
const path = require("path");
const config = require("../config.json");
const {
  resolveArtifactsRoot,
  ensureDir,
  atomicWriteJson,
  readJsonFile,
  newId
} = require("./artifact_store");
const { listExperiments } = require("./experiment_registry");
const { getLatestExecutionReview } = require("./execution_review");
const { applyDecayRetireIfEligible } = require("./lifecycle_manager");

function incubationPath(hypothesisId, options = {}) {
  return path.join(resolveArtifactsRoot(options), "incubations", `${hypothesisId}.json`);
}

function loadIncubation(hypothesisId, options = {}) {
  return readJsonFile(incubationPath(hypothesisId, options), null);
}

function resolveDecayConfig(overrides = {}) {
  const cfg = config.research_pipeline?.decay_monitor || {};
  const o = overrides.decay_monitor || overrides;
  return {
    min_experiments: Number(o.min_experiments ?? cfg.min_experiments ?? 2),
    rqs_drop_threshold: Number(o.rqs_drop_threshold ?? cfg.rqs_drop_threshold ?? 8),
    max_mean_drag_bps: Number(o.max_mean_drag_bps ?? cfg.max_mean_drag_bps ?? 25),
    min_trades_for_drag: Number(o.min_trades_for_drag ?? cfg.min_trades_for_drag ?? 2)
  };
}

function decayReviewsDir(hypothesisId, options = {}) {
  return path.join(resolveArtifactsRoot(options), "decay_reviews", hypothesisId);
}

function decayReviewPath(hypothesisId, reviewId, options = {}) {
  return path.join(decayReviewsDir(hypothesisId, options), `${reviewId}.json`);
}

function computePromotionTrend(decisions = []) {
  if (decisions.length >= 2) {
    const rank = { reject: 0, hold: 1, promote: 2 };
    const latest = rank[decisions[0]] ?? 1;
    const prior = rank[decisions[1]] ?? 1;
    if (latest > prior) return "improving";
    if (latest < prior) return "regressing";
  } else if (decisions[0] === "promote") {
    return "improving";
  }
  return "stalled";
}

function summarizeExperimentEvidence(exp = {}) {
  const cross =
    exp.promotion_evidence?.cross_section ||
    exp.validation_results?.cross_section_summary ||
    null;
  const aggregate = exp.aggregate_summary || exp.promotion_evidence?.aggregate || null;
  return {
    experiment_id: exp.experiment_id,
    completed_at: exp.completed_at,
    promotion_decision: exp.promotion_decision?.decision || null,
    research_quality_score: exp.research_quality_score,
    symbol_count: exp.symbols?.length || (exp.symbol ? 1 : 0),
    pass_rate: cross?.pass_rate ?? aggregate?.pass_rate ?? null,
    hard_reject_count: cross?.hard_reject_count ?? aggregate?.hard_reject_count ?? null,
    batch_mode: cross?.symbol_count > 1 || (aggregate?.symbol_count || 0) > 1
  };
}

function assessDecay(hypothesisId, options = {}) {
  const cfg = resolveDecayConfig(options);
  const { experiments } = listExperiments({ hypothesis_id: hypothesisId }, options);
  const recent = experiments
    .slice()
    .sort((a, b) =>
      String(b.completed_at || b.started_at || "").localeCompare(
        String(a.completed_at || a.started_at || "")
      )
    )
    .slice(0, 5);
  const experiment_summaries = recent.map(summarizeExperimentEvidence);
  const decisions = recent
    .map((exp) => exp.promotion_decision?.decision || null)
    .filter(Boolean);
  const promotionTrend = computePromotionTrend(decisions);

  const incubation = loadIncubation(hypothesisId, options);
  const executionReview =
    options.execution_review ||
    (incubation?.last_execution_review_id
      ? readJsonFile(
          path.join(
            resolveArtifactsRoot(options),
            "execution_reviews",
            hypothesisId,
            `${incubation.last_execution_review_id}.json`
          ),
          null
        )
      : null) ||
    getLatestExecutionReview(hypothesisId, options);

  const reasons = [];
  let status = "stable";
  let suggested_action = "continue";

  const holdCount = decisions.filter((d) => d === "hold").length;
  const rejectStreak =
    decisions.length >= 2 && decisions[0] === "reject" && decisions[1] === "reject";

  if (rejectStreak) {
    status = "failed";
    reasons.push("consecutive_experiment_rejects");
    suggested_action = "retire";
  }

  if (incubation?.status === "failed") {
    status = "failed";
    reasons.push("incubation_status_failed");
    suggested_action = "mark_degraded";
  }

  if (
    executionReview &&
    executionReview.trade_count >= cfg.min_trades_for_drag &&
    Number.isFinite(executionReview.mean_drag_bps) &&
    executionReview.mean_drag_bps > cfg.max_mean_drag_bps
  ) {
    status = "failed";
    reasons.push(`execution_drag_exceeds_${cfg.max_mean_drag_bps}bps`);
    suggested_action = "mark_degraded";
  }

  if (status !== "failed") {
    const rqsValues = recent
      .map((exp) => exp.research_quality_score)
      .filter((v) => Number.isFinite(v));
    if (rqsValues.length >= 2 && rqsValues[0] < rqsValues[1] - cfg.rqs_drop_threshold) {
      status = "degrading";
      reasons.push(`rqs_drop_${Number((rqsValues[1] - rqsValues[0]).toFixed(2))}`);
      suggested_action = "rerun";
    }

    if (holdCount >= 2) {
      status = "degrading";
      reasons.push("multiple_recent_holds");
      suggested_action = "pause";
    }

    if (promotionTrend === "regressing") {
      status = "degrading";
      reasons.push("promotion_trend_regressing");
      suggested_action = suggested_action === "continue" ? "rerun" : suggested_action;
    }

    const latestBatch = experiment_summaries.find((e) => e.batch_mode && e.pass_rate != null);
    if (latestBatch && latestBatch.pass_rate < 1 && status === "stable") {
      status = "degrading";
      reasons.push(`batch_pass_rate_${latestBatch.pass_rate}`);
      suggested_action = "rerun";
    }
  }

  if (status === "stable" && reasons.length === 0) {
    reasons.push("no_decay_signals_detected");
  }

  return {
    status,
    reasons,
    suggested_action,
    metrics: {
      recent_decisions: decisions,
      promotion_trend: promotionTrend,
      hold_count: holdCount,
      execution_mean_drag_bps: executionReview?.mean_drag_bps ?? null,
      execution_trade_count: executionReview?.trade_count ?? 0,
      execution_attribution_confidence: executionReview?.attribution_confidence ?? null,
      latest_rqs: recent[0]?.research_quality_score ?? null,
      incubation_status: incubation?.status ?? null
    },
    incubation_id: incubation?.incubation_id || null,
    execution_review_id: executionReview?.review_id || null,
    experiments_used: recent.map((exp) => exp.experiment_id),
    experiment_summaries,
    batch_evidence: experiment_summaries.filter((e) => e.batch_mode)
  };
}

function buildDecayReview(hypothesisId, options = {}) {
  if (!hypothesisId) throw new Error("hypothesis_id required");
  const assessment = assessDecay(hypothesisId, options);
  const review_id = newId("DCR");
  const record = {
    review_id,
    hypothesis_id: hypothesisId,
    assessed_at: new Date().toISOString(),
    status: assessment.status,
    reasons: assessment.reasons,
    suggested_action: assessment.suggested_action,
    evidence: {
      experiments_used: assessment.experiments_used,
      experiment_summaries: assessment.experiment_summaries,
      batch_evidence: assessment.batch_evidence,
      incubation_id: assessment.incubation_id,
      incubation_status: assessment.metrics.incubation_status,
      execution_review_id: assessment.execution_review_id,
      promotion_trend: assessment.metrics.promotion_trend,
      metrics: assessment.metrics
    }
  };

  const filePath = decayReviewPath(hypothesisId, review_id, options);
  ensureDir(path.dirname(filePath));
  atomicWriteJson(filePath, record);

  const retire_transition = applyDecayRetireIfEligible(hypothesisId, record, options);

  return { review_id, record, path: filePath, retire_transition };
}

function getLatestDecayReview(hypothesisId, options = {}) {
  const dir = decayReviewsDir(hypothesisId, options);
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse();
  if (!files.length) return null;
  return readJsonFile(path.join(dir, files[0]), null);
}

module.exports = {
  resolveDecayConfig,
  assessDecay,
  buildDecayReview,
  getLatestDecayReview
};
