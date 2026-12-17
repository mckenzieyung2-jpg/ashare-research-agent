"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildPitReleaseAudit } = require("./pit_release_audit");

describe("PIT release gate", () => {
  it("freezes an incomplete release to the previous complete membership", () => {
    const audit = buildPitReleaseAudit({ snapshots: [
      {
        version_id: "jan", as_of: "2024-01-31", effective_from: "2024-02-01",
        point_in_time: true, release_evidence_required: true,
        release_evidence: [{ id: "AAA-revenue", observed_at: "2024-01-31", released_at: "2024-01-30", effective_from: "2024-01-30" }],
        members: [{ symbol: "AAA" }]
      },
      {
        version_id: "feb", as_of: "2024-02-29", effective_from: "2024-03-01",
        point_in_time: true, release_evidence_required: true,
        release_evidence: [{ id: "BBB-profit", observed_at: "2024-02-29", released_at: "2024-03-10", effective_from: "2024-03-10" }],
        members: [{ symbol: "BBB" }]
      }
    ] });
    assert.equal(audit.schema, "pit_release_audit.v1");
    assert.equal(audit.complete_snapshot_count, 1);
    assert.equal(audit.frozen_snapshot_count, 1);
    assert.equal(audit.resolved_universe.snapshots[1].members[0].symbol, "AAA");
    assert.ok(audit.leakage_warnings.some((row) => row.reason.includes("released_after_snapshot_as_of")));
  });

  it("marks current overlays unavailable for historical membership", () => {
    const audit = buildPitReleaseAudit({ snapshots: [{
      version_id: "only", as_of: "2024-01-31", effective_from: "2024-02-01",
      point_in_time: true, release_evidence_required: true,
      release_evidence: [{ id: "growth", observed_at: "2024-01-31", released_at: "2024-01-30", current_overlay: true }],
      members: [{ symbol: "AAA" }]
    }] });
    assert.equal(audit.unavailable_snapshot_count, 1);
    assert.equal(audit.resolved_universe.snapshots.length, 0);
    assert.ok(audit.leakage_warnings.some((row) => row.reason.includes("current_overlay_forbidden_in_history")));
  });
});
