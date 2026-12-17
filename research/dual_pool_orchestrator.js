"use strict";

const path = require("path");
const { readJson } = require("../atomic_json_store");
const { runtimePath } = require("../runtime_paths");
const {
  buildDynamicOpportunityPoolSnapshot,
  resolveCoreSnapshotForDate,
  resolveInferenceUniversePolicy
} = require("./research_universe");

const DEFAULT_CORE_UNIVERSE_PATH = runtimePath(
  "research_universe",
  "current_core_universe.json"
);
const DEFAULT_MAX_AGE_DAYS = 45;

function dateAgeDays(date, asOf) {
  if (!date || !asOf) return null;
  const start = new Date(`${String(date).slice(0, 10)}T12:00:00Z`);
  const end = new Date(`${String(asOf).slice(0, 10)}T12:00:00Z`);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return null;
  return Math.floor((end - start) / 86_400_000);
}

function unwrapCoreUniverse(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.schema === "research_universe.operational.v1") {
    return raw.universe || raw.snapshot || null;
  }
  return raw;
}

function loadCoreUniverseState(options = {}) {
  const asOf = String(options.as_of || options.asOf || new Date().toISOString().slice(0, 10));
  const sourcePath = path.resolve(
    options.core_universe_path ||
      options.coreUniversePath ||
      process.env.ASHARE_CORE_UNIVERSE_PATH ||
      DEFAULT_CORE_UNIVERSE_PATH
  );
  const raw = readJson(sourcePath, null);
  const universe = unwrapCoreUniverse(raw);
  const snapshot = universe ? resolveCoreSnapshotForDate(universe, asOf) : null;
  const effectiveFrom = snapshot?.effective_from || snapshot?.as_of || null;
  const ageDays = dateAgeDays(effectiveFrom, asOf);
  const maxAgeDays = Math.max(
    1,
    Number(options.maximum_core_age_days ?? options.maximumCoreAgeDays ?? DEFAULT_MAX_AGE_DAYS)
  );
  const stale =
    !snapshot ||
    !effectiveFrom ||
    (Number.isFinite(ageDays) && ageDays > maxAgeDays) ||
    (raw?.expires_at && String(raw.expires_at).slice(0, 10) < asOf);
  const reasons = [];
  if (!raw) reasons.push("core_universe_file_missing");
  else if (!snapshot) reasons.push("no_effective_core_snapshot");
  if (snapshot && stale) reasons.push("core_universe_stale");
  return {
    schema: "research_universe.core_state.v1",
    available: Boolean(snapshot),
    usable: Boolean(snapshot) && !stale,
    stale,
    as_of: asOf,
    source_path: sourcePath,
    version_id: snapshot?.version_id || null,
    effective_from: effectiveFrom,
    age_days: ageDays,
    maximum_age_days: maxAgeDays,
    member_count: Number(snapshot?.member_count ?? snapshot?.members?.length ?? 0),
    snapshot,
    reasons
  };
}

function resolveHistoryRows(symbol, evidenceBySymbol) {
  const evidence = evidenceBySymbol?.get?.(symbol) || evidenceBySymbol?.[symbol] || {};
  return Number(evidence.history_rows ?? evidence.bar_count ?? evidence.bars?.length ?? 0);
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function annotateRowsWithDualPool(rows, options = {}) {
  const asOf = String(options.as_of || options.asOf || new Date().toISOString().slice(0, 10));
  const coreState = options.core_state || loadCoreUniverseState({ ...options, as_of: asOf });
  const evidenceBySymbol = options.evidence_by_symbol || options.evidenceBySymbol || new Map();
  let coreCount = 0;
  let opportunityOnlyCount = 0;
  let mlEligibleCount = 0;
  let scannerOnlyCount = 0;

  const annotated = (rows || []).map((row) => {
    if (!row || typeof row !== "object" || !row.symbol) return row;
    const evidence = evidenceBySymbol?.get?.(row.symbol) || evidenceBySymbol?.[row.symbol] || {};
    let inference;
    if (!coreState.usable) {
      inference = {
        schema: "research_universe.inference_policy.v1",
        symbol: row.symbol,
        core_universe_version: coreState.version_id,
        in_core_universe: false,
        out_of_universe: null,
        ml_prediction_allowed: false,
        confidence_multiplier: 0,
        scanner_only: true,
        evidence: {
          history_rows: resolveHistoryRows(row.symbol, evidenceBySymbol),
          data_quality_score: finiteOrNull(row.data_quality_score ?? row.data_quality?.score),
          distribution_drift_score: finiteOrNull(evidence.distribution_drift_score)
        },
        reasons: coreState.reasons
      };
    } else {
      inference = resolveInferenceUniversePolicy(
        row.symbol,
        coreState.snapshot,
        {
          history_rows: resolveHistoryRows(row.symbol, evidenceBySymbol),
          data_quality_score: row.data_quality_score ?? row.data_quality?.score,
          distribution_drift_score: evidence.distribution_drift_score
        },
        {
          minimum_history_rows: options.minimum_history_rows ?? 252,
          minimum_data_quality_score: options.minimum_data_quality_score ?? 75,
          maximum_distribution_drift_score: options.maximum_distribution_drift_score ?? 0.35,
          out_of_universe_multiplier: options.out_of_universe_multiplier ?? 0.65,
          // Scanner does not currently calculate model-distribution drift.
          // Out-of-core ML therefore remains pending instead of being silently trusted.
          require_distribution_drift_score: true
        }
      );
    }
    if (inference.in_core_universe) coreCount += 1;
    else opportunityOnlyCount += 1;
    if (inference.ml_prediction_allowed) mlEligibleCount += 1;
    if (inference.scanner_only) scannerOnlyCount += 1;
    return {
      ...row,
      pool_context: {
        schema: "research_universe.candidate_context.v1",
        as_of: asOf,
        pool: inference.in_core_universe
          ? "core_and_opportunity"
          : coreState.usable
            ? "opportunity_only"
            : "opportunity_unclassified",
        core_universe_available: coreState.available,
        core_universe_usable: coreState.usable,
        core_universe_stale: coreState.stale,
        core_universe_version: coreState.version_id,
        core_effective_from: coreState.effective_from,
        inference_policy: inference
      }
    };
  });

  return {
    rows: annotated,
    core_state: coreState,
    counts: {
      candidate_count: annotated.filter((row) => row?.symbol).length,
      core_and_opportunity: coreCount,
      opportunity_only: opportunityOnlyCount,
      ml_prediction_eligible: mlEligibleCount,
      scanner_only: scannerOnlyCount
    }
  };
}

function buildDualPoolScanContext(scanPayload, annotated, options = {}) {
  const asOf = String(options.as_of || options.asOf || new Date().toISOString().slice(0, 10));
  const opportunity = buildDynamicOpportunityPoolSnapshot(
    { results: annotated.rows },
    { as_of: asOf, limit: options.opportunity_limit ?? 30 }
  );
  const contextBySymbol = new Map(
    annotated.rows
      .filter((row) => row?.symbol && row?.pool_context)
      .map((row) => [row.symbol, row.pool_context])
  );
  opportunity.candidates = opportunity.candidates.map((row) => ({
    ...row,
    pool_context: contextBySymbol.get(row.symbol) || null
  }));
  const snapshot = annotated.core_state.snapshot || {};
  const coreMembers = (snapshot.members || []).map((member) => ({
    symbol: member.symbol || null,
    name: member.name || null,
    industry: member.industry || null,
    eligibility_rank: finiteOrNull(member.eligibility_rank),
    previous_rank: finiteOrNull(member.previous_rank),
    average_turnover_cny: finiteOrNull(member.average_turnover_cny),
    data_quality_score: finiteOrNull(member.data_quality_score),
    tenure_months: finiteOrNull(member.tenure_months),
    membership_action: member.membership_action || null,
    protected_by_minimum_residence: member.protected_by_minimum_residence === true
  }));
  return {
    schema: "research_universe.dual_pool.v1",
    as_of: asOf,
    policy: {
      core_role: "stable_training_validation_universe",
      opportunity_role: "dynamic_scanner_research_queue",
      opportunity_changes_training_membership: false,
      out_of_core_ml_requires_drift_evidence: true
    },
    core: {
      available: annotated.core_state.available,
      usable: annotated.core_state.usable,
      stale: annotated.core_state.stale,
      version_id: annotated.core_state.version_id,
      effective_from: annotated.core_state.effective_from,
      member_count: annotated.core_state.member_count,
      age_days: annotated.core_state.age_days,
      maximum_age_days: annotated.core_state.maximum_age_days,
      reasons: annotated.core_state.reasons,
      turnover: snapshot.turnover || null,
      stability_policy: snapshot.stability_policy || snapshot.policy?.stability_policy || null,
      members: coreMembers
    },
    opportunity,
    counts: annotated.counts,
    compatibility: {
      existing_candidate_arrays_preserved: true,
      pool_context_added_per_candidate: true
    }
  };
}

module.exports = {
  DEFAULT_CORE_UNIVERSE_PATH,
  loadCoreUniverseState,
  annotateRowsWithDualPool,
  buildDualPoolScanContext
};
