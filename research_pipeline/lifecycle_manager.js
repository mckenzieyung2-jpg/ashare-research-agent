/**
 * Artifact-backed hypothesis lifecycle transitions.
 */
const fs = require("fs");
const path = require("path");
const config = require("../config.json");
const {
  resolveArtifactsRoot,
  ensureDir,
  readJsonFile,
  newId
} = require("./artifact_store");
const {
  getHypothesis,
  updateHypothesisStatus,
  updateHypothesisMeta,
  assertTransition
} = require("./hypothesis_registry");

function lifecycleEventsPath(hypothesisId, options = {}) {
  return path.join(resolveArtifactsRoot(options), "lifecycle_events", `${hypothesisId}.jsonl`);
}

function appendLifecycleEvent(hypothesisId, event, options = {}) {
  const filePath = lifecycleEventsPath(hypothesisId, options);
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, `${JSON.stringify(event)}\n`, "utf8");
  return event;
}

function getLifecycleHistory(hypothesisId, options = {}) {
  const filePath = lifecycleEventsPath(hypothesisId, options);
  if (!fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, "utf8").trim();
  if (!text) return [];
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch (_) {
        return null;
      }
    })
    .filter(Boolean);
}

function transitionHypothesis(hypothesisId, toStatus, evidence = {}, options = {}) {
  const hypothesis = getHypothesis(hypothesisId, options);
  if (!hypothesis) throw new Error(`hypothesis not found: ${hypothesisId}`);

  assertTransition(hypothesis.status, toStatus);

  const event = {
    event_id: newId("LCE"),
    hypothesis_id: hypothesisId,
    from_status: hypothesis.status,
    to_status: toStatus,
    at: new Date().toISOString(),
    evidence: evidence || {}
  };

  appendLifecycleEvent(hypothesisId, event, options);

  const meta = {
    last_lifecycle_event_id: event.event_id,
    last_transition_at: event.at
  };
  if (evidence.experiment_id) meta.last_promotion_experiment_id = evidence.experiment_id;
  if (evidence.incubation_id) meta.active_incubation_id = evidence.incubation_id;
  if (toStatus === "retired") meta.active_incubation_id = null;

  const updated = updateHypothesisStatus(hypothesisId, toStatus, meta, options);
  return {
    hypothesis_id: hypothesisId,
    previous_status: hypothesis.status,
    status: updated.status,
    event
  };
}

function recordLifecycleNote(hypothesisId, evidence = {}, options = {}) {
  const hypothesis = getHypothesis(hypothesisId, options);
  if (!hypothesis) throw new Error(`hypothesis not found: ${hypothesisId}`);

  const event = {
    event_id: newId("LCE"),
    hypothesis_id: hypothesisId,
    from_status: hypothesis.status,
    to_status: hypothesis.status,
    at: new Date().toISOString(),
    evidence: evidence || {}
  };
  appendLifecycleEvent(hypothesisId, event, options);

  const meta = { last_lifecycle_event_id: event.event_id, last_transition_at: event.at };
  if (evidence.incubation_id) meta.active_incubation_id = evidence.incubation_id;
  updateHypothesisMeta(hypothesisId, meta, options);
  return event;
}

function retireHypothesis(hypothesisId, reason = "", options = {}) {
  const hypothesis = getHypothesis(hypothesisId, options);
  if (!hypothesis) throw new Error(`hypothesis not found: ${hypothesisId}`);

  const evidence = {
    type: "retire",
    reason: String(reason || "manual_retire").trim() || "manual_retire",
    ...(options.evidence || {}),
    decay_review_id: options.decay_review_id || options.evidence?.decay_review_id || null
  };

  const result = transitionHypothesis(hypothesisId, "retired", evidence, options);

  try {
    const { clearPaperTradeContext } = require("../paper_trade_context");
    clearPaperTradeContext();
  } catch (_) {
    /* optional */
  }

  return result;
}

function shouldAutoRetireOnDecay(options = {}) {
  const cfg = config.research_pipeline?.decay_monitor || {};
  if (options.apply_retire === true) return true;
  if (options.apply_retire === false) return false;
  return cfg.auto_retire_on_failed === true;
}

function applyDecayRetireIfEligible(hypothesisId, decayRecord, options = {}) {
  if (!decayRecord || decayRecord.status !== "failed") return null;
  if (!shouldAutoRetireOnDecay(options)) return null;

  const hypothesis = getHypothesis(hypothesisId, options);
  if (!hypothesis) throw new Error(`hypothesis not found: ${hypothesisId}`);
  if (hypothesis.status === "retired") return null;

  if (hypothesis.status === "incubating_paper") {
    transitionHypothesis(
      hypothesisId,
      "degraded",
      {
        type: "decay_failed",
        decay_review_id: decayRecord.review_id,
        incubation_id: decayRecord.evidence?.incubation_id || null
      },
      options
    );
  }

  const refreshed = getHypothesis(hypothesisId, options);
  if (refreshed.status !== "degraded" && refreshed.status !== "incubating_paper") {
    return null;
  }

  return retireHypothesis(hypothesisId, `decay_failed:${decayRecord.review_id}`, {
    ...options,
    decay_review_id: decayRecord.review_id,
    evidence: {
      type: "decay_auto_retire",
      decay_review_id: decayRecord.review_id
    }
  });
}

module.exports = {
  lifecycleEventsPath,
  appendLifecycleEvent,
  getLifecycleHistory,
  transitionHypothesis,
  recordLifecycleNote,
  retireHypothesis,
  shouldAutoRetireOnDecay,
  applyDecayRetireIfEligible
};
