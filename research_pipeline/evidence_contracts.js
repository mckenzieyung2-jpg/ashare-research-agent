/** Immutable evidence bundle and structured single-agent committee contracts. */
const path = require("path");
const {
  resolveArtifactsRoot,
  atomicWriteJson,
  readJsonFile,
  hashPayloadFull
} = require("./artifact_store");

const EVIDENCE_STATUSES = new Set(["succeeded", "degraded", "failed", "withheld", "unavailable"]);
const VERDICTS = new Set(["support", "oppose", "watch", "insufficient_evidence"]);
const EVIDENCE_LANES = [
  "pit_snapshot", "data_health", "dual_pool", "alpha", "mtf", "backtest",
  "parameter", "ml", "market_ecology", "strategy_router"
];

function artifactDir(options = {}) {
  return path.join(resolveArtifactsRoot(options), "evidence_objects");
}

function bundleDir(options = {}) {
  return path.join(resolveArtifactsRoot(options), "evidence_bundles");
}

function normalizeStatus(value, fallback = "unavailable") {
  const status = String(value || fallback).toLowerCase();
  if (!EVIDENCE_STATUSES.has(status)) throw new Error(`invalid evidence status: ${status}`);
  return status;
}

function persistEvidenceObject(input = {}, options = {}) {
  const payload = input.payload === undefined ? null : input.payload;
  const artifact_hash = hashPayloadFull({ schema: input.schema || "unknown.v1", payload });
  const record = {
    schema: input.schema || "unknown.v1",
    artifact_hash,
    source: input.source || "gabriella",
    as_of: input.as_of || null,
    known_at: input.known_at || new Date().toISOString(),
    payload
  };
  const filePath = path.join(artifactDir(options), `${artifact_hash}.json`);
  const existing = readJsonFile(filePath, null);
  if (!existing) atomicWriteJson(filePath, record);
  return { record, path: filePath };
}

function makeEvidenceRef(lane, input = {}, options = {}) {
  const status = normalizeStatus(input.status, input.payload == null ? "unavailable" : "succeeded");
  const stored = persistEvidenceObject({
    schema: input.schema || `research.${lane}.v1`,
    payload: input.payload ?? null,
    source: input.source || "gabriella",
    as_of: input.as_of || null,
    known_at: input.known_at || null
  }, options);
  return {
    evidence_id: `EVD_${stored.record.artifact_hash.slice(0, 20).toUpperCase()}`,
    lane,
    schema: stored.record.schema,
    artifact_hash: stored.record.artifact_hash,
    artifact_path: stored.path,
    as_of: stored.record.as_of,
    known_at: stored.record.known_at,
    source: stored.record.source,
    status,
    quality: {
      score: input.quality?.score ?? null,
      grade: input.quality?.grade ?? null,
      trust_level: input.quality?.trust_level ?? null,
      degraded: status === "degraded" || input.quality?.degraded === true
    },
    missing_reason: status === "unavailable" || status === "withheld" || status === "failed"
      ? input.missing_reason || input.error || null
      : null
  };
}

function buildEvidenceBundle(input = {}, options = {}) {
  const knownInputs = input.evidence || {};
  const refs = [];
  for (const lane of EVIDENCE_LANES) {
    const evidence = knownInputs[lane] || { status: "unavailable", missing_reason: "not_collected" };
    refs.push(makeEvidenceRef(lane, evidence, options));
  }
  for (const [lane, evidence] of Object.entries(knownInputs)) {
    if (!EVIDENCE_LANES.includes(lane)) refs.push(makeEvidenceRef(lane, evidence, options));
  }
  const core = {
    schema: "research_evidence_bundle.v1",
    experiment_id: input.experiment_id || null,
    hypothesis_id: input.hypothesis_id || null,
    run_signature: input.run_signature || null,
    symbols: input.symbols || [],
    date_range: input.date_range || null,
    created_at: input.created_at || new Date().toISOString(),
    evidence: refs
  };
  const bundle_hash = hashPayloadFull(core);
  const record = { ...core, bundle_hash, immutable: true };
  const filePath = path.join(bundleDir(options), `${bundle_hash}.json`);
  if (!readJsonFile(filePath, null)) atomicWriteJson(filePath, record);
  return { record, path: filePath };
}

function evidenceIds(bundle = {}) {
  return new Set((bundle.evidence || []).map((row) => row.evidence_id));
}

function validateCommitteeSummary(summary = {}, bundle = {}) {
  if (summary.schema !== "research_committee_summary.v1") throw new Error("invalid committee summary schema");
  if (!VERDICTS.has(summary.verdict)) throw new Error(`invalid committee verdict: ${summary.verdict}`);
  const refs = evidenceIds(bundle);
  for (const ref of summary.evidence_refs || []) {
    if (!refs.has(ref)) throw new Error(`committee summary references unknown evidence_id: ${ref}`);
  }
  if ((summary.next_action || []).length > 1) throw new Error("committee summary allows at most one next_action");
  if (summary.boundary?.shadow_only !== true || summary.boundary?.autonomous_execution_allowed === true) {
    throw new Error("committee summary must remain shadow-only");
  }
  return summary;
}

function buildCommitteeSummary(bundle = {}, proposed = null) {
  if (proposed) return validateCommitteeSummary(proposed, bundle);
  const rows = bundle.evidence || [];
  const usable = rows.filter((row) => row.status === "succeeded" || row.status === "degraded");
  const unavailable = rows.filter((row) => !["succeeded", "degraded"].includes(row.status));
  const degraded = rows.filter((row) => row.status === "degraded");
  const critical = new Set(["pit_snapshot", "data_health", "alpha"]);
  const criticalMissing = unavailable.filter((row) => critical.has(row.lane));
  const verdict = criticalMissing.length ? "insufficient_evidence" : "watch";
  return validateCommitteeSummary({
    schema: "research_committee_summary.v1",
    verdict,
    confidence: {
      evidence_completeness: rows.length ? usable.length / rows.length : 0,
      data_trust: criticalMissing.length ? "low" : degraded.length ? "medium" : "high",
      cross_module_consistency: "unavailable"
    },
    supporting_evidence: usable.map((row) => row.evidence_id),
    contradicting_evidence: [],
    unknowns: unavailable.map((row) => ({ lane: row.lane, reason: row.missing_reason || row.status })),
    next_action: criticalMissing.length ? [{ action: "collect_missing_evidence", lane: criticalMissing[0].lane }] : [],
    evidence_refs: usable.map((row) => row.evidence_id),
    boundary: {
      shadow_only: true,
      not_financial_advice: true,
      autonomous_execution_allowed: false,
      automatic_promotion_allowed: false
    }
  }, bundle);
}

module.exports = {
  EVIDENCE_STATUSES,
  EVIDENCE_LANES,
  VERDICTS,
  persistEvidenceObject,
  makeEvidenceRef,
  buildEvidenceBundle,
  validateCommitteeSummary,
  buildCommitteeSummary
};
