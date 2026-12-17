"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  loadCoreUniverseState,
  annotateRowsWithDualPool,
  buildDualPoolScanContext
} = require("./dual_pool_orchestrator");

function coreFile(effectiveFrom = "2026-07-01") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gabriella-dual-pool-"));
  const file = path.join(dir, "current.json");
  fs.writeFileSync(file, JSON.stringify({
    schema: "research_universe.operational.v1",
    universe: {
      schema: "research_universe.core.v2",
      version_id: "core-2026-06-test",
      as_of: "2026-06-30",
      effective_from: effectiveFrom,
      member_count: 1,
      members: [{ symbol: "600001.SH", name: "核心样本", eligibility_rank: 1, data_quality_score: 99 }]
    }
  }));
  return file;
}

test("dual-pool scanner annotation separates core and opportunity-only names", () => {
  const coreState = loadCoreUniverseState({
    core_universe_path: coreFile(),
    as_of: "2026-07-27"
  });
  const evidence = new Map([
    ["600001.SH", { history_rows: 500 }],
    ["600601.SH", { history_rows: 500 }]
  ]);
  const annotated = annotateRowsWithDualPool([
    { symbol: "600001.SH", final_score: 80, data_quality_score: 95 },
    { symbol: "600601.SH", final_score: 90, data_quality_score: 95 }
  ], {
    as_of: "2026-07-27",
    core_state: coreState,
    evidence_by_symbol: evidence
  });
  assert.equal(annotated.rows[0].pool_context.pool, "core_and_opportunity");
  assert.equal(annotated.rows[0].pool_context.inference_policy.ml_prediction_allowed, true);
  assert.equal(annotated.rows[1].pool_context.pool, "opportunity_only");
  assert.equal(annotated.rows[1].pool_context.inference_policy.ml_prediction_allowed, false);
  assert.ok(
    annotated.rows[1].pool_context.inference_policy.reasons.includes(
      "distribution_drift_unavailable"
    )
  );
  const dual = buildDualPoolScanContext({}, annotated, { as_of: "2026-07-27" });
  assert.equal(dual.opportunity.candidates[0].symbol, "600601.SH");
  assert.equal(dual.counts.core_and_opportunity, 1);
  assert.equal(dual.counts.opportunity_only, 1);
  assert.equal(dual.core.members[0].name, "核心样本");
  assert.equal(dual.core.members[0].eligibility_rank, 1);
});

test("missing or stale core universe is explicit and never guesses membership", () => {
  const stale = loadCoreUniverseState({
    core_universe_path: coreFile("2026-04-01"),
    as_of: "2026-07-27",
    maximum_core_age_days: 45
  });
  assert.equal(stale.available, true);
  assert.equal(stale.usable, false);
  assert.equal(stale.stale, true);
  const annotated = annotateRowsWithDualPool(
    [{ symbol: "600001.SH", data_quality_score: 95 }],
    { as_of: "2026-07-27", core_state: stale }
  );
  assert.equal(annotated.rows[0].pool_context.pool, "opportunity_unclassified");
  assert.equal(annotated.rows[0].pool_context.inference_policy.ml_prediction_allowed, false);
  assert.ok(
    annotated.rows[0].pool_context.inference_policy.reasons.includes("core_universe_stale")
  );
});
