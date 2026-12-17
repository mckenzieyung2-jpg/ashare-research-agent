/**
 * Experiment registry — one artifact per research run (blueprint §4.2).
 */
const fs = require("fs");
const path = require("path");
const {
  resolveArtifactsRoot,
  ensureDir,
  atomicWriteJson,
  readJsonFile,
  todayYmd,
  newId
} = require("./artifact_store");

const EXPERIMENT_STATUSES = new Set(["running", "completed", "failed"]);

function experimentsRoot(options = {}) {
  return path.join(resolveArtifactsRoot(options), "experiments");
}

function experimentDirForDate(dateStr, options = {}) {
  return path.join(experimentsRoot(options), String(dateStr).slice(0, 10));
}

function experimentPath(experimentId, dateStr, options = {}) {
  return path.join(experimentDirForDate(dateStr, options), `${experimentId}.json`);
}

function findExperimentPath(experimentId, options = {}) {
  const root = experimentsRoot(options);
  if (!fs.existsSync(root)) return null;
  const dateDirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const dir of dateDirs) {
    const candidate = path.join(root, dir.name, `${experimentId}.json`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function summarizeBundle(bundle = {}) {
  if (!bundle || typeof bundle !== "object") return null;
  const diag = bundle.factor_diagnostics || {};
  return {
    factor_health: diag.factor_health ?? null,
    rank_ic: diag.rank_ic ?? null,
    sample_size: diag.sample_size ?? null,
    rolling_ic_ir: bundle.rolling_ic?.rank_ic_ir ?? bundle.rolling_ic?.ic_ir ?? null,
    robustness_verdict: bundle.robustness?.verdict ?? null,
    overfit_warning: bundle.overfit?.warning ?? null,
    early_stop_in_bundle: bundle.early_stop_in_bundle === true
  };
}

function summarizeGate(gate = {}) {
  if (!gate || typeof gate !== "object") return null;
  return {
    accepted: gate.accepted === true,
    hard_reject: gate.hard_reject === true,
    soft_reject: gate.soft_reject === true,
    confidence_level: gate.confidence_level ?? null,
    hard_rejection_reasons: gate.hard_rejection_reasons || gate.rejection_reasons || [],
    soft_reject_reasons: gate.soft_reject_reasons || []
  };
}

function createExperiment(meta = {}, options = {}) {
  const startedAt = new Date();
  const dateStr = meta.started_at ? String(meta.started_at).slice(0, 10) : todayYmd();
  const experiment_id = meta.experiment_id || newId("EXP");
  const record = {
    experiment_id,
    hypothesis_id: meta.hypothesis_id || null,
    symbol: meta.symbol || null,
    symbols: Array.isArray(meta.symbols) ? meta.symbols.slice() : meta.symbol ? [meta.symbol] : [],
    dataset_snapshot_id: meta.dataset_snapshot_id || null,
    factor_style: meta.factor_style || "scanner",
    config_hash: meta.config_hash || null,
    feature_set_version: meta.feature_set_version || null,
    reproducibility: meta.reproducibility || null,
    date_range: meta.date_range || null,
    runner_mode: meta.runner_mode || "alpha_research",
    run_signature: meta.run_signature || null,
    status: "running",
    started_at: startedAt.toISOString(),
    completed_at: null,
    validation_results: null,
    research_quality_score: null,
    promotion_decision: null,
    error: null
  };

  const filePath = experimentPath(experiment_id, dateStr, options);
  ensureDir(path.dirname(filePath));
  atomicWriteJson(filePath, record);
  return { experiment_id, path: filePath, record, date: dateStr };
}

function finalizeExperiment(experimentId, payload = {}, options = {}) {
  const filePath =
    payload.path ||
    findExperimentPath(experimentId, options) ||
    experimentPath(experimentId, payload.date || todayYmd(), options);
  const existing = readJsonFile(filePath, null);
  if (!existing) throw new Error(`experiment not found: ${experimentId}`);

  const status = payload.status && EXPERIMENT_STATUSES.has(payload.status) ? payload.status : "completed";
  const record = {
    ...existing,
    ...payload,
    experiment_id: experimentId,
    status,
    completed_at: payload.completed_at || new Date().toISOString(),
    validation_results: payload.validation_results ?? existing.validation_results,
    research_quality_score: payload.research_quality_score ?? existing.research_quality_score,
    promotion_decision: payload.promotion_decision ?? existing.promotion_decision,
    dataset_snapshot_id: payload.dataset_snapshot_id ?? existing.dataset_snapshot_id,
    config_hash: payload.config_hash ?? existing.config_hash,
    feature_set_version: payload.feature_set_version ?? existing.feature_set_version,
    reproducibility: payload.reproducibility ?? existing.reproducibility,
    per_symbol_results: payload.per_symbol_results ?? existing.per_symbol_results,
    aggregate_summary: payload.aggregate_summary ?? existing.aggregate_summary,
    promotion_evidence: payload.promotion_evidence ?? existing.promotion_evidence,
    run_signature: payload.run_signature ?? existing.run_signature,
    evidence_bundle: payload.evidence_bundle ?? existing.evidence_bundle,
    committee_summary: payload.committee_summary ?? existing.committee_summary,
    result_manifest: payload.result_manifest ?? existing.result_manifest,
    error: payload.error ?? (status === "failed" ? payload.error || existing.error : null)
  };

  atomicWriteJson(filePath, record);
  return { record, path: filePath };
}

function getExperiment(experimentId, options = {}) {
  const filePath = findExperimentPath(experimentId, options);
  if (!filePath) return null;
  return readJsonFile(filePath, null);
}

function listExperiments(filters = {}, options = {}) {
  const root = experimentsRoot(options);
  if (!fs.existsSync(root)) return { experiments: [], total: 0 };
  const since = filters.since ? String(filters.since).slice(0, 10) : null;
  const rows = [];
  const dateDirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();

  for (const date of dateDirs) {
    if (since && date < since) continue;
    const dir = path.join(root, date);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    for (const file of files) {
      const rec = readJsonFile(path.join(dir, file), null);
      if (!rec) continue;
      if (filters.hypothesis_id && rec.hypothesis_id !== filters.hypothesis_id) continue;
      if (filters.status && rec.status !== filters.status) continue;
      rows.push(rec);
    }
  }

  rows.sort((a, b) =>
    String(b.completed_at || b.started_at || "").localeCompare(String(a.completed_at || a.started_at || ""))
  );

  return { experiments: rows, total: rows.length };
}

module.exports = {
  EXPERIMENT_STATUSES,
  experimentsRoot,
  experimentPath,
  findExperimentPath,
  summarizeBundle,
  summarizeGate,
  createExperiment,
  finalizeExperiment,
  getExperiment,
  listExperiments
};
