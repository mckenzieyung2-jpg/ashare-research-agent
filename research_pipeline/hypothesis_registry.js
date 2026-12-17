/**
 * Hypothesis registry — research idea lifecycle metadata (blueprint §4.1).
 */
const path = require("path");
const {
  resolveArtifactsRoot,
  atomicWriteJson,
  readJsonFile,
  todayYmd
} = require("./artifact_store");

const HYPOTHESIS_STATUSES = [
  "draft",
  "validated",
  "candidate",
  "incubating_paper",
  "approved_shadow",
  "active",
  "degraded",
  "retired"
];

const STATUS_SET = new Set(HYPOTHESIS_STATUSES);

const ALLOWED_TRANSITIONS = {
  draft: new Set(["validated", "retired"]),
  validated: new Set(["candidate", "draft", "retired"]),
  candidate: new Set(["incubating_paper", "validated", "retired"]),
  incubating_paper: new Set(["approved_shadow", "degraded", "retired"]),
  approved_shadow: new Set(["active", "degraded", "retired"]),
  active: new Set(["degraded", "retired"]),
  degraded: new Set(["candidate", "retired"]),
  retired: new Set([])
};

function hypothesesPath(options = {}) {
  return path.join(resolveArtifactsRoot(options), "hypotheses.json");
}

function emptyStore() {
  return {
    meta: { version: 1, last_updated: todayYmd() },
    hypotheses: []
  };
}

function loadStore(options = {}) {
  const filePath = hypothesesPath(options);
  const parsed = readJsonFile(filePath, null);
  if (!parsed || !Array.isArray(parsed.hypotheses)) return emptyStore();
  return {
    meta: parsed.meta || { version: 1, last_updated: todayYmd() },
    hypotheses: parsed.hypotheses
  };
}

function saveStore(store, options = {}) {
  const payload = {
    meta: {
      ...(store.meta || {}),
      version: 1,
      last_updated: todayYmd()
    },
    hypotheses: Array.isArray(store.hypotheses) ? store.hypotheses : []
  };
  atomicWriteJson(hypothesesPath(options), payload);
  return payload;
}

function normalizeFamily(family) {
  const raw = String(family || "general")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return raw || "GENERAL";
}

function nextHypothesisId(family, store) {
  const fam = normalizeFamily(family);
  const prefix = `HYP_${fam}_`;
  const existing = (store.hypotheses || [])
    .map((h) => h.hypothesis_id)
    .filter((id) => String(id || "").startsWith(prefix));
  let maxSeq = 0;
  for (const id of existing) {
    const m = String(id).match(/_(\d+)$/);
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }
  return `${prefix}${String(maxSeq + 1).padStart(3, "0")}`;
}

function validateHypothesisRecord(record) {
  if (!record.hypothesis_id) throw new Error("hypothesis_id required");
  if (!record.title) throw new Error("title required");
  if (!STATUS_SET.has(record.status)) throw new Error(`invalid status: ${record.status}`);
}

function registerHypothesis(input = {}, options = {}) {
  const store = loadStore(options);
  const now = new Date().toISOString();
  const family = input.family || "general";
  const hypothesis_id = input.hypothesis_id || nextHypothesisId(family, store);
  if (store.hypotheses.some((h) => h.hypothesis_id === hypothesis_id)) {
    throw new Error(`hypothesis_id already exists: ${hypothesis_id}`);
  }

  const record = {
    hypothesis_id,
    title: String(input.title || "").trim(),
    family: String(family),
    owner: input.owner != null ? String(input.owner) : "Gabriella",
    status: input.status && STATUS_SET.has(input.status) ? input.status : "draft",
    regime_scope: Array.isArray(input.regime_scope) ? input.regime_scope.slice() : [],
    universe_scope: input.universe_scope != null ? String(input.universe_scope) : "ashare_mainboard_liquid",
    holding_horizon_days: Number(input.holding_horizon_days ?? input.forward_horizon ?? 5),
    rebalance_frequency: input.rebalance_frequency != null ? String(input.rebalance_frequency) : "daily",
    source_modules: Array.isArray(input.source_modules)
      ? input.source_modules.slice()
      : ["research_pipeline/pipeline_runner.js", "research/alpha_research_runner.js"],
    factor_style: String(input.factor_style || "scanner").toLowerCase(),
    last_validation_id: null,
    last_research_quality_score: null,
    capacity_notes: input.capacity_notes != null ? String(input.capacity_notes) : null,
    kill_conditions: Array.isArray(input.kill_conditions) ? input.kill_conditions.slice() : [],
    created_at: now,
    updated_at: now
  };

  if (!record.title) throw new Error("title is required");
  validateHypothesisRecord(record);
  store.hypotheses.push(record);
  saveStore(store, options);
  return { hypothesis_id: record.hypothesis_id, record };
}

function getHypothesis(hypothesisId, options = {}) {
  const store = loadStore(options);
  return store.hypotheses.find((h) => h.hypothesis_id === hypothesisId) || null;
}

function listHypotheses(filters = {}, options = {}) {
  const store = loadStore(options);
  let rows = store.hypotheses.slice();
  if (filters.status) {
    rows = rows.filter((h) => h.status === filters.status);
  }
  if (filters.family) {
    const fam = String(filters.family).toLowerCase();
    rows = rows.filter((h) => String(h.family || "").toLowerCase() === fam);
  }
  if (filters.factor_style) {
    const fs = String(filters.factor_style).toLowerCase();
    rows = rows.filter((h) => String(h.factor_style || "").toLowerCase() === fs);
  }
  return { meta: store.meta, hypotheses: rows, total: rows.length };
}

function assertTransition(fromStatus, toStatus) {
  if (!STATUS_SET.has(toStatus)) throw new Error(`invalid status: ${toStatus}`);
  const allowed = ALLOWED_TRANSITIONS[fromStatus] || new Set();
  if (!allowed.has(toStatus)) {
    throw new Error(`illegal status transition: ${fromStatus} -> ${toStatus}`);
  }
}

function updateHypothesisStatus(hypothesisId, status, meta = {}, options = {}) {
  const store = loadStore(options);
  const idx = store.hypotheses.findIndex((h) => h.hypothesis_id === hypothesisId);
  if (idx < 0) throw new Error(`hypothesis not found: ${hypothesisId}`);
  const current = store.hypotheses[idx];
  assertTransition(current.status, status);
  const updated = {
    ...current,
    ...meta,
    status,
    updated_at: new Date().toISOString()
  };
  validateHypothesisRecord(updated);
  store.hypotheses[idx] = updated;
  saveStore(store, options);
  return updated;
}

function updateHypothesisMeta(hypothesisId, meta = {}, options = {}) {
  const store = loadStore(options);
  const idx = store.hypotheses.findIndex((h) => h.hypothesis_id === hypothesisId);
  if (idx < 0) throw new Error(`hypothesis not found: ${hypothesisId}`);
  const current = store.hypotheses[idx];
  const updated = {
    ...current,
    ...meta,
    status: current.status,
    updated_at: new Date().toISOString()
  };
  validateHypothesisRecord(updated);
  store.hypotheses[idx] = updated;
  saveStore(store, options);
  return updated;
}

function updateHypothesisValidation(hypothesisId, { experiment_id, research_quality_score } = {}, options = {}) {
  const store = loadStore(options);
  const idx = store.hypotheses.findIndex((h) => h.hypothesis_id === hypothesisId);
  if (idx < 0) throw new Error(`hypothesis not found: ${hypothesisId}`);
  const current = store.hypotheses[idx];
  const updated = {
    ...current,
    last_validation_id: experiment_id ?? current.last_validation_id,
    last_research_quality_score:
      research_quality_score != null ? Number(research_quality_score) : current.last_research_quality_score,
    updated_at: new Date().toISOString()
  };
  store.hypotheses[idx] = updated;
  saveStore(store, options);
  return updated;
}

function buildHypothesisReview(hypothesisId, options = {}) {
  const hypothesis = getHypothesis(hypothesisId, options);
  if (!hypothesis) throw new Error(`hypothesis not found: ${hypothesisId}`);

  const { listExperiments } = require("./experiment_registry");
  const { diffReproducibilitySummary } = require("./artifact_store");
  const { getLifecycleHistory } = require("./lifecycle_manager");
  const { getIncubation } = require("./incubation_tracker");
  const { getLatestExecutionReview } = require("./execution_review");
  const { getLatestDecayReview } = require("./decay_monitor");
  const { formatRunCommand } = require("./cli_helpers");

  const isActiveIncubation = (record) =>
    record && (record.status === "running" || record.status === "paused");
  const { experiments } = listExperiments({ hypothesis_id: hypothesisId }, options);
  const recent = experiments.slice(0, 5).map((exp) => ({
    experiment_id: exp.experiment_id,
    started_at: exp.started_at,
    completed_at: exp.completed_at,
    status: exp.status,
    research_quality_score: exp.research_quality_score,
    promotion_decision: exp.promotion_decision?.decision || null,
    symbol_count: exp.symbols?.length || (exp.symbol ? 1 : 0),
    dataset_snapshot_id: exp.dataset_snapshot_id || null,
    config_hash: exp.config_hash || null
  }));

  const lastExp = recent[0] || null;
  const lastDecision = lastExp?.promotion_decision || experiments[0]?.promotion_decision?.decision || null;

  const lifecycleEvents = getLifecycleHistory(hypothesisId, options).slice(-3).reverse();
  const incubation = getIncubation(hypothesisId, options);
  const executionReview = getLatestExecutionReview(hypothesisId, options);
  const decayReview = getLatestDecayReview(hypothesisId, options);

  let last_promotion_basis = null;
  for (const exp of experiments) {
    if (exp.promotion_decision?.decision === "promote") {
      last_promotion_basis = {
        experiment_id: exp.experiment_id,
        decision: exp.promotion_decision.decision,
        rationale: exp.promotion_decision.rationale || null,
        research_quality_score: exp.research_quality_score,
        completed_at: exp.completed_at
      };
      break;
    }
  }

  let last_hold_or_reject = null;
  for (const exp of experiments) {
    const pd = exp.promotion_decision;
    if (!pd || pd.decision === "promote") continue;
    last_hold_or_reject = {
      experiment_id: exp.experiment_id,
      decision: pd.decision,
      blocking_risks: pd.blocking_risks || [],
      required_checks: pd.required_checks || [],
      completed_at: exp.completed_at
    };
    break;
  }

  const lifecycle_detail = {
    recent_events: lifecycleEvents,
    last_promotion_basis,
    last_hold_or_reject
  };

  const execution_summary = executionReview
    ? {
        review_id: executionReview.review_id,
        trade_count: executionReview.trade_count,
        mean_drag_bps: executionReview.mean_drag_bps,
        total_fees: executionReview.total_fees,
        attribution_confidence: executionReview.attribution_confidence || null,
        signal_vs_execution_note: executionReview.signal_vs_execution_note
      }
    : null;

  const active_incubation = incubation
    ? {
        incubation_id: incubation.incubation_id,
        status: incubation.status,
        is_active: isActiveIncubation(incubation),
        started_at: incubation.started_at,
        symbols: incubation.symbols || []
      }
    : null;

  const status_coherence = {
    hypothesis_status: hypothesis.status,
    incubation_status: incubation?.status || null,
    aligned:
      hypothesis.status === "incubating_paper"
        ? isActiveIncubation(incubation)
        : hypothesis.status === "degraded"
          ? incubation?.status === "failed" || incubation?.status === "paused" || !incubation
          : hypothesis.status === "approved_shadow"
            ? incubation?.status === "completed"
            : hypothesis.status === "retired"
              ? !isActiveIncubation(incubation)
              : !incubation || !isActiveIncubation(incubation)
  };

  const decay = decayReview
    ? {
        review_id: decayReview.review_id,
        status: decayReview.status,
        reasons: decayReview.reasons,
        suggested_action: decayReview.suggested_action,
        assessed_at: decayReview.assessed_at
      }
    : null;

  const STAGE_LABELS = {
    draft: "Draft — not yet validated",
    validated: "Validated — awaiting promotion",
    candidate: "Candidate — ready for incubation",
    incubating_paper: "Paper incubation",
    approved_shadow: "Approved for shadow",
    active: "Active",
    degraded: "Degraded",
    retired: "Retired"
  };

  const lifecycle = {
    stage: hypothesis.status,
    stage_label: STAGE_LABELS[hypothesis.status] || hypothesis.status,
    since: hypothesis.updated_at
  };

  const decisionSequence = experiments
    .slice(0, 5)
    .map((exp) => exp.promotion_decision?.decision || null)
    .filter(Boolean);

  let promotion_trend = "stalled";
  if (decisionSequence.length >= 2) {
    const rank = { reject: 0, hold: 1, promote: 2 };
    const latest = rank[decisionSequence[0]] ?? 1;
    const prior = rank[decisionSequence[1]] ?? 1;
    if (latest > prior) promotion_trend = "improving";
    else if (latest < prior) promotion_trend = "regressing";
  } else if (decisionSequence[0] === "promote") {
    promotion_trend = "improving";
  }

  const recent_blockers = [];
  const blockerCounts = {};
  for (const exp of experiments.slice(0, 3)) {
    const pd = exp.promotion_decision;
    if (!pd || pd.decision === "promote") continue;
    for (const risk of pd.blocking_risks || []) {
      blockerCounts[risk] = (blockerCounts[risk] || 0) + 1;
    }
    for (const check of pd.required_checks || []) {
      blockerCounts[check] = (blockerCounts[check] || 0) + 1;
    }
  }
  for (const [key, count] of Object.entries(blockerCounts).sort((a, b) => b[1] - a[1])) {
    recent_blockers.push({ item: key, count });
    if (recent_blockers.length >= 5) break;
  }

  let recommended_action = "none";
  if (hypothesis.status === "retired") {
    recommended_action = "pause";
  } else if (hypothesis.status === "degraded") {
    recommended_action = decay?.suggested_action === "rerun" ? "re_run" : "retire";
  } else if (hypothesis.status === "approved_shadow") {
    recommended_action = "continue_incubation";
  } else if (decay?.status === "failed" && hypothesis.status === "incubating_paper") {
    recommended_action = "retire";
  } else if (decay?.status === "failed") {
    recommended_action = "retire";
  } else if (decay?.suggested_action === "rerun") {
    recommended_action = "re_run";
  } else if (decay?.suggested_action === "pause" || decay?.suggested_action === "mark_degraded") {
    recommended_action = "pause";
  } else if (lastDecision === "promote" && hypothesis.status === "validated") {
    recommended_action = "promote";
  } else if (hypothesis.status === "candidate") {
    recommended_action = "incubate";
  } else if (hypothesis.status === "incubating_paper") {
    recommended_action =
      decay?.suggested_action === "continue" ? "continue_incubation" : decay?.suggested_action || "continue_incubation";
  } else if (lastDecision === "hold") {
    recommended_action = "resolve_checks";
  } else if (lastDecision === "reject") {
    recommended_action = "re_run";
  } else if (hypothesis.status === "draft") {
    recommended_action = "re_run";
  }

  let reproducibility_note = null;
  if (experiments.length >= 2) {
    const diff = diffReproducibilitySummary(
      experiments[1].reproducibility || { config_hash: experiments[1].config_hash },
      experiments[0].reproducibility || { config_hash: experiments[0].config_hash }
    );
    if (diff.changed_keys.length > 0) {
      reproducibility_note = `Config changed since prior experiment: ${diff.changed_keys.slice(0, 5).join(", ")}`;
    } else if (!diff.same_feature_set) {
      reproducibility_note = "feature_set_version changed between recent experiments";
    }
  }

  const next_steps = [];
  const defaultSymbol = hypothesis.factor_style === "scanner" ? "600519.SH" : "600519.SH";

  if (hypothesis.status === "draft") {
    next_steps.push(`Run: ${formatRunCommand(hypothesisId, defaultSymbol)}`);
  } else if (hypothesis.status === "validated") {
    if (lastDecision === "promote" && lastExp) {
      next_steps.push(
        `Promote with: node index.js research-pipeline promote ${hypothesisId} ${lastExp.experiment_id}`
      );
    } else if (lastDecision === "hold") {
      next_steps.push(`Re-run: ${formatRunCommand(hypothesisId, defaultSymbol)}`);
      next_steps.push("Resolve required_checks from last promotion_decision before promoting.");
    } else {
      next_steps.push(`Re-run: ${formatRunCommand(hypothesisId, defaultSymbol)}`);
    }
  } else if (hypothesis.status === "candidate") {
    const expId = last_promotion_basis?.experiment_id || lastExp?.experiment_id;
    if (expId) {
      next_steps.push(
        `Start incubation: node index.js research-pipeline incubate ${hypothesisId} ${expId}`
      );
    } else {
      next_steps.push("Promote a completed experiment before incubation.");
    }
  } else if (hypothesis.status === "incubating_paper") {
    next_steps.push(`Run: node index.js research-pipeline incubation-review ${hypothesisId}`);
    next_steps.push(`Run: node index.js research-pipeline decay-review ${hypothesisId}`);
    if (decay?.status === "failed") {
      next_steps.push(
        `Auto-retire: node index.js research-pipeline decay-review ${hypothesisId} --apply-retire`
      );
      next_steps.push(`Manual retire: node index.js research-pipeline retire ${hypothesisId} decay_failed`);
    }
  } else if (hypothesis.status === "degraded") {
    next_steps.push(`Re-run research: ${formatRunCommand(hypothesisId, defaultSymbol)}`);
    next_steps.push(`Or retire: node index.js research-pipeline retire ${hypothesisId} degraded`);
    if (active_incubation?.is_active) {
      next_steps.push("Incubation was paused/failed — review decay evidence before re-incubating.");
    }
  } else if (hypothesis.status === "approved_shadow") {
    next_steps.push("Incubation passed — proceed to shadow deployment workflow (manual).");
    next_steps.push(`Monitor: node index.js research-pipeline decay-review ${hypothesisId}`);
  } else if (hypothesis.status === "retired") {
    next_steps.push("Hypothesis retired — no further action unless re-opened to draft.");
  } else {
    next_steps.push("Review recent experiments and monitoring metrics.");
  }

  if (lastDecision === "hold" && experiments[0]?.promotion_decision?.required_checks) {
    next_steps.push(`Required checks: ${experiments[0].promotion_decision.required_checks.join("; ")}`);
  }
  if (recent_blockers.length) {
    next_steps.push(`Top blockers: ${recent_blockers.map((b) => b.item).slice(0, 3).join("; ")}`);
  }

  return {
    banner: "BACKTEST / RESEARCH ONLY",
    hypothesis: {
      hypothesis_id: hypothesis.hypothesis_id,
      title: hypothesis.title,
      family: hypothesis.family,
      status: hypothesis.status,
      factor_style: hypothesis.factor_style,
      regime_scope: hypothesis.regime_scope,
      universe_scope: hypothesis.universe_scope,
      holding_horizon_days: hypothesis.holding_horizon_days,
      created_at: hypothesis.created_at,
      updated_at: hypothesis.updated_at
    },
    lifecycle,
    validation: {
      last_validation_id: hypothesis.last_validation_id,
      last_research_quality_score: hypothesis.last_research_quality_score
    },
    promotion_trend: {
      trend: promotion_trend,
      recent_decisions: decisionSequence
    },
    recent_blockers,
    recommended_action,
    reproducibility_note,
    lifecycle_detail,
    active_incubation,
    incubation,
    status_coherence,
    execution_summary,
    decay,
    recent_experiments: recent,
    next_steps
  };
}

module.exports = {
  HYPOTHESIS_STATUSES,
  ALLOWED_TRANSITIONS,
  hypothesesPath,
  loadStore,
  saveStore,
  registerHypothesis,
  getHypothesis,
  listHypotheses,
  updateHypothesisStatus,
  updateHypothesisMeta,
  updateHypothesisValidation,
  buildHypothesisReview,
  assertTransition
};
