"use strict";

const crypto = require("crypto");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function sha256(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function dateValue(value) {
  const text = String(value || "").slice(0, 10);
  return DATE_RE.test(text) ? text : null;
}

function memberSymbol(member) {
  return String(member?.symbol || member || "").trim().toUpperCase();
}

function evidenceRows(snapshot) {
  return Array.isArray(snapshot?.release_evidence)
    ? snapshot.release_evidence
    : Array.isArray(snapshot?.source_records)
      ? snapshot.source_records
      : [];
}

function auditEvidenceRow(row, snapshotAsOf) {
  const observedAt = dateValue(row?.observed_at);
  const releasedAt = dateValue(row?.released_at ?? row?.ann_date);
  const effectiveFrom = dateValue(row?.effective_from);
  const reasons = [];
  if (!observedAt) reasons.push("observed_at_missing");
  if (!releasedAt) reasons.push("released_at_missing");
  if (observedAt && observedAt > snapshotAsOf) reasons.push("observed_after_snapshot_as_of");
  if (releasedAt && releasedAt > snapshotAsOf) reasons.push("released_after_snapshot_as_of");
  if (releasedAt && effectiveFrom && effectiveFrom < releasedAt) reasons.push("effective_before_release");
  if (row?.current_overlay === true || row?.point_in_time === false) {
    reasons.push("current_overlay_forbidden_in_history");
  }
  return {
    id: row?.id || row?.symbol || row?.field || null,
    observed_at: observedAt,
    released_at: releasedAt,
    effective_from: effectiveFrom,
    available: reasons.length === 0,
    reasons
  };
}

function memberChanges(previous, current) {
  const previousSet = new Set((previous?.members || []).map(memberSymbol).filter(Boolean));
  const currentSet = new Set((current?.members || []).map(memberSymbol).filter(Boolean));
  return {
    entered_symbols: [...currentSet].filter((symbol) => !previousSet.has(symbol)).sort(),
    exited_symbols: [...previousSet].filter((symbol) => !currentSet.has(symbol)).sort(),
    retained_symbols: [...currentSet].filter((symbol) => previousSet.has(symbol)).sort()
  };
}

function buildPitReleaseAudit(universe, options = {}) {
  const snapshots = (Array.isArray(universe?.snapshots) ? universe.snapshots : [universe])
    .filter(Boolean)
    .slice()
    .sort((a, b) => String(a.effective_from || a.as_of).localeCompare(String(b.effective_from || b.as_of)));
  const freezeIncomplete = options.freeze_incomplete !== false;
  let lastComplete = null;
  const auditedSnapshots = [];
  const leakageWarnings = [];

  for (const snapshot of snapshots) {
    const asOf = dateValue(snapshot.as_of ?? snapshot.effective_as_of);
    const effectiveFrom = dateValue(snapshot.effective_from ?? snapshot.effective_as_of ?? snapshot.as_of);
    if (!asOf || !effectiveFrom) throw new Error("PIT release audit requires valid as_of and effective_from dates");
    const evidence = evidenceRows(snapshot).map((row) => auditEvidenceRow(row, asOf));
    const evidenceRequired = snapshot.release_evidence_required === true || options.require_release_evidence === true;
    const reasons = [];
    if (effectiveFrom < asOf) reasons.push("effective_from_before_as_of");
    if (snapshot.point_in_time === false) reasons.push("snapshot_not_point_in_time");
    if (evidenceRequired && evidence.length === 0) reasons.push("release_evidence_missing");
    for (const item of evidence) reasons.push(...item.reasons.map((reason) => `${item.id || "record"}:${reason}`));
    if (snapshot.current_overlay_in_historical_membership === true) reasons.push("current_overlay_forbidden_in_history");

    const complete = reasons.length === 0;
    let status = complete ? "complete" : "unavailable";
    let sourceSnapshot = snapshot;
    if (!complete && freezeIncomplete && lastComplete) {
      status = "frozen_previous_complete";
      sourceSnapshot = lastComplete.source_snapshot;
    }
    const changes = memberChanges(auditedSnapshots.at(-1)?.resolved_snapshot, sourceSnapshot);
    const auditRow = {
      as_of: asOf,
      effective_from: effectiveFrom,
      version_id: snapshot.version_id || null,
      source_version_id: sourceSnapshot.version_id || null,
      source_snapshot_hash: sha256(sourceSnapshot.members || []),
      status,
      complete,
      member_count: (sourceSnapshot.members || []).length,
      reasons: [...new Set(reasons)],
      release_evidence: evidence,
      changes,
      resolved_snapshot: {
        ...sourceSnapshot,
        as_of: asOf,
        effective_from: effectiveFrom,
        release_gate_status: status,
        release_gate_source_version_id: sourceSnapshot.version_id || null
      }
    };
    if (complete) lastComplete = { source_snapshot: snapshot };
    if (reasons.length) leakageWarnings.push(...reasons.map((reason) => ({ as_of: asOf, reason })));
    auditedSnapshots.push(auditRow);
  }

  const resolvedUniverse = {
    schema: "research_universe.monthly.pit_release_gated.v1",
    // A bad source row may still be safely excluded or replaced by the last
    // complete snapshot. Keep its warning in the audit, but describe the
    // resolved universe according to what the strategy runner will consume.
    point_in_time: auditedSnapshots.every((row) => row.status !== "unavailable"),
    source_had_release_warnings: leakageWarnings.length > 0,
    snapshot_count: auditedSnapshots.length,
    snapshots: auditedSnapshots
      .filter((row) => row.status !== "unavailable")
      .map((row) => row.resolved_snapshot)
  };
  return {
    schema: "pit_release_audit.v1",
    generated_at: new Date().toISOString(),
    research_only: true,
    freeze_incomplete: freezeIncomplete,
    snapshot_count: auditedSnapshots.length,
    complete_snapshot_count: auditedSnapshots.filter((row) => row.complete).length,
    frozen_snapshot_count: auditedSnapshots.filter((row) => row.status === "frozen_previous_complete").length,
    unavailable_snapshot_count: auditedSnapshots.filter((row) => row.status === "unavailable").length,
    leakage_warning_count: leakageWarnings.length,
    leakage_warnings: leakageWarnings,
    snapshots: auditedSnapshots.map(({ resolved_snapshot, ...row }) => row),
    resolved_universe: resolvedUniverse,
    audit_hash: sha256(auditedSnapshots.map(({ resolved_snapshot, ...row }) => row))
  };
}

module.exports = { buildPitReleaseAudit, auditEvidenceRow, memberChanges, sha256 };
