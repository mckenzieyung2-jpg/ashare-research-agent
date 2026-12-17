/** Content-bound run signatures and resumable stage checkpoints. */
const fs = require("fs");
const path = require("path");
const {
  resolveArtifactsRoot,
  atomicWriteJson,
  readJsonFile,
  hashPayloadFull
} = require("./artifact_store");

function checkpointsDir(options = {}) {
  return path.join(resolveArtifactsRoot(options), "run_checkpoints");
}

function checkpointPath(runSignature, options = {}) {
  return path.join(checkpointsDir(options), `${runSignature}.json`);
}

function buildRunSignature(input = {}) {
  return hashPayloadFull({
    schema: "research_run_signature.v1",
    hypothesis_id: input.hypothesis_id || null,
    symbols: (input.symbols || []).map(String).map((s) => s.toUpperCase()).sort(),
    date_range: input.date_range || null,
    pit_snapshot_id: input.pit_snapshot_id || null,
    config_hash: input.config_hash || null,
    feature_set_version: input.feature_set_version || null,
    strategy: input.strategy || null,
    parameter_hash: input.parameter_hash || null,
    portfolio_fingerprint: input.portfolio_fingerprint || null,
    cost_semantics: input.cost_semantics || null,
    execution_semantics: input.execution_semantics || null
  });
}

function getCheckpoint(runSignature, options = {}) {
  return readJsonFile(checkpointPath(runSignature, options), null);
}

function createCheckpoint(meta = {}, options = {}) {
  const run_signature = meta.run_signature || buildRunSignature(meta);
  const filePath = checkpointPath(run_signature, options);
  const existing = readJsonFile(filePath, null);
  if (existing) return { record: existing, path: filePath, resumed: true };
  const now = new Date().toISOString();
  const record = {
    schema: "research_run_checkpoint.v1",
    run_signature,
    status: "running",
    experiment_id: meta.experiment_id || null,
    created_at: now,
    updated_at: now,
    stages: {}
  };
  atomicWriteJson(filePath, record);
  return { record, path: filePath, resumed: false };
}

function updateCheckpoint(runSignature, patch = {}, options = {}) {
  const filePath = checkpointPath(runSignature, options);
  const existing = readJsonFile(filePath, null);
  if (!existing) throw new Error(`checkpoint not found: ${runSignature}`);
  const record = { ...existing, ...patch, run_signature: runSignature, updated_at: new Date().toISOString() };
  atomicWriteJson(filePath, record);
  return record;
}

function recordStage(runSignature, stage, payload = {}, options = {}) {
  const existing = getCheckpoint(runSignature, options);
  if (!existing) throw new Error(`checkpoint not found: ${runSignature}`);
  const previous = existing.stages?.[stage];
  if (previous?.status === "succeeded" && payload.status !== "succeeded") return existing;
  return updateCheckpoint(runSignature, {
    stages: {
      ...(existing.stages || {}),
      [stage]: {
        status: payload.status || "succeeded",
        artifact_hash: payload.artifact_hash || null,
        result: payload.result ?? null,
        error: payload.error || null,
        completed_at: payload.completed_at || new Date().toISOString()
      }
    }
  }, options);
}

function successfulStage(runSignature, stage, options = {}) {
  const row = getCheckpoint(runSignature, options)?.stages?.[stage];
  return row?.status === "succeeded" ? row : null;
}

function findCompletedExperiment(runSignature, options = {}) {
  const cp = getCheckpoint(runSignature, options);
  if (cp?.status !== "completed" || !cp.experiment_id) return null;
  const { getExperiment } = require("./experiment_registry");
  const experiment = getExperiment(cp.experiment_id, options);
  return experiment?.status === "completed" ? experiment : null;
}

module.exports = {
  checkpointsDir,
  checkpointPath,
  buildRunSignature,
  getCheckpoint,
  createCheckpoint,
  updateCheckpoint,
  recordStage,
  successfulStage,
  findCompletedExperiment
};
