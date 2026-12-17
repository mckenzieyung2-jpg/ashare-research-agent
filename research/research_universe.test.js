const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildCoreResearchPoolSnapshot,
  buildMonthlyCoreResearchUniverse,
  buildStabilizedMonthlyCoreResearchUniverse,
  resolveCoreSnapshotForDate,
  buildDynamicOpportunityPoolSnapshot,
  resolveInferenceUniversePolicy
} = require("./research_universe");

function eligible(symbol, overrides = {}) {
  return {
    symbol,
    name: "测试公司",
    industry: "测试行业",
    listed_days: 900,
    average_turnover_cny: 300_000_000,
    data_quality_score: 95,
    trade_status: "1",
    ...overrides
  };
}

test("core research pool is deterministic and never consumes scanner scores", () => {
  const rows = [
    eligible("600001.SH", { final_score: 99, average_turnover_cny: 200_000_000 }),
    eligible("600002.SH", { final_score: 1, average_turnover_cny: 500_000_000 }),
    eligible("600003.SH", { is_st: true, data_quality_score: 100 })
  ];
  const snapshot = buildCoreResearchPoolSnapshot(rows, { as_of: "2026-07-24", target_size: 2 });
  assert.equal(snapshot.member_count, 2);
  assert.equal(snapshot.scanner_score_used_for_membership, false);
  assert.deepEqual(snapshot.members.map((row) => row.symbol), ["600002.SH", "600001.SH"]);
  assert.match(snapshot.version_id, /^core-2026-07-/);
});

test("sector-balanced constituent pool has no share-price ceiling", () => {
  const rows = [
    eligible("600001.SH", { industry: "银行", last_price: 12, total_market_cap_cny: 900, index_constituent: true }),
    eligible("600002.SH", { industry: "银行", last_price: 9, total_market_cap_cny: 800, index_constituent: true }),
    eligible("300001.SZ", { industry: "医药生物", last_price: 35, total_market_cap_cny: 500, index_constituent: true }),
    eligible("688001.SH", { industry: "电子", last_price: 49.99, total_market_cap_cny: 400, index_constituent: true }),
    eligible("600003.SH", { industry: "煤炭", last_price: 50.01, total_market_cap_cny: 700, index_constituent: true }),
    eligible("600004.SH", { industry: "通信", last_price: 20, total_market_cap_cny: 600, index_constituent: false })
  ];
  const snapshot = buildCoreResearchPoolSnapshot(rows, {
    as_of: "2026-08-10",
    effective_from: "2026-08-11",
    target_size: 4,
    require_index_constituent: true,
    sector_balanced: true
  });
  assert.deepEqual(snapshot.members.map((row) => row.symbol), ["600001.SH", "600003.SH", "300001.SZ", "688001.SH"]);
  assert.ok(snapshot.members.some((row) => row.last_price > 50));
  assert.equal(snapshot.policy.max_price, null);
  assert.equal(snapshot.policy.require_index_constituent, true);
  assert.equal(snapshot.policy.sector_balanced, true);
});

test("monthly core universe applies a snapshot only from its effective date", () => {
  const universe = buildMonthlyCoreResearchUniverse(
    [
      { as_of: "2025-01-31", effective_from: "2025-02-03", candidates: [eligible("600001.SH")] },
      { as_of: "2025-02-28", effective_from: "2025-03-03", candidates: [eligible("600002.SH")] }
    ],
    { target_size: 1 }
  );
  assert.equal(resolveCoreSnapshotForDate(universe, "2025-02-28").members[0].symbol, "600001.SH");
  assert.equal(resolveCoreSnapshotForDate(universe, "2025-03-03").members[0].symbol, "600002.SH");
  assert.equal(universe.snapshot_count, 2);
});

test("stabilized monthly universe uses entry and exit rank buffers", () => {
  const month1 = Array.from({ length: 5 }, (_, index) =>
    eligible(`60000${index + 1}.SH`, { average_turnover_cny: 1_000_000_000 - index * 10_000_000 })
  );
  const month2 = [
    eligible("600006.SH", { average_turnover_cny: 1_100_000_000 }),
    eligible("600001.SH", { average_turnover_cny: 1_000_000_000 }),
    eligible("600002.SH", { average_turnover_cny: 990_000_000 }),
    eligible("600003.SH", { average_turnover_cny: 980_000_000 }),
    eligible("600004.SH", { average_turnover_cny: 970_000_000 }),
    eligible("600005.SH", { average_turnover_cny: 960_000_000 })
  ];
  const universe = buildStabilizedMonthlyCoreResearchUniverse(
    [
      { as_of: "2025-01-31", effective_from: "2025-02-03", candidates: month1 },
      { as_of: "2025-02-28", effective_from: "2025-03-03", candidates: month2 }
    ],
    { target_size: 3, entry_rank: 3, exit_rank: 5, minimum_residence_months: 1 }
  );
  assert.equal(universe.schema, "research_universe.monthly.v2");
  assert.deepEqual(
    universe.snapshots[1].members.map((row) => row.symbol),
    ["600001.SH", "600002.SH", "600003.SH"]
  );
  assert.equal(universe.snapshots[1].turnover.churn_rate, 0);
  assert.ok(
    universe.snapshots[1].members.every((row) => row.membership_action === "retained_exit_buffer")
  );
});

test("minimum residence is overridden by hard ineligibility", () => {
  const first = [
    eligible("600001.SH", { average_turnover_cny: 500_000_000 }),
    eligible("600002.SH", { average_turnover_cny: 400_000_000 })
  ];
  const second = [
    eligible("600001.SH", { is_st: true, average_turnover_cny: 600_000_000 }),
    eligible("600003.SH", { average_turnover_cny: 550_000_000 }),
    eligible("600002.SH", { average_turnover_cny: 400_000_000 })
  ];
  const universe = buildStabilizedMonthlyCoreResearchUniverse(
    [
      { as_of: "2025-01-31", effective_from: "2025-02-03", candidates: first },
      { as_of: "2025-02-28", effective_from: "2025-03-03", candidates: second }
    ],
    { target_size: 2, entry_rank: 2, exit_rank: 3, minimum_residence_months: 3 }
  );
  assert.deepEqual(
    universe.snapshots[1].members.map((row) => row.symbol),
    ["600002.SH", "600003.SH"]
  );
  assert.equal(universe.snapshots[1].turnover.exited_count, 1);
  assert.equal(universe.snapshots[1].turnover.entered_count, 1);
});

test("minimum residence protects a newly entered eligible member from rank noise", () => {
  const first = [
    eligible("600001.SH", { average_turnover_cny: 500_000_000 }),
    eligible("600002.SH", { average_turnover_cny: 400_000_000 }),
    eligible("600003.SH", { average_turnover_cny: 300_000_000 })
  ];
  const second = [
    eligible("600003.SH", { average_turnover_cny: 700_000_000 }),
    eligible("600004.SH", { average_turnover_cny: 600_000_000 }),
    eligible("600005.SH", { average_turnover_cny: 550_000_000 }),
    eligible("600001.SH", { average_turnover_cny: 500_000_000 }),
    eligible("600002.SH", { average_turnover_cny: 400_000_000 })
  ];
  const universe = buildStabilizedMonthlyCoreResearchUniverse(
    [
      { as_of: "2025-01-31", effective_from: "2025-02-03", candidates: first },
      { as_of: "2025-02-28", effective_from: "2025-03-03", candidates: second }
    ],
    { target_size: 2, entry_rank: 2, exit_rank: 3, minimum_residence_months: 3 }
  );
  assert.deepEqual(
    universe.snapshots[1].members.map((row) => row.symbol),
    ["600001.SH", "600002.SH"]
  );
  assert.ok(
    universe.snapshots[1].members.every(
      (row) => row.membership_action === "retained_minimum_residence"
    )
  );
});

test("stabilized universe can advance from an operational seed snapshot", () => {
  const seed = buildStabilizedMonthlyCoreResearchUniverse(
    [{
      as_of: "2026-05-29",
      effective_from: "2026-06-01",
      candidates: [eligible("600001.SH"), eligible("600002.SH")],
    }],
    { target_size: 2, entry_rank: 2, exit_rank: 3, minimum_residence_months: 3 }
  ).snapshots[0];
  const advanced = buildStabilizedMonthlyCoreResearchUniverse(
    [{
      as_of: "2026-06-30",
      effective_from: "2026-07-01",
      candidates: [
        eligible("600003.SH", { average_turnover_cny: 900_000_000 }),
        eligible("600001.SH", { average_turnover_cny: 500_000_000 }),
        eligible("600002.SH", { average_turnover_cny: 400_000_000 }),
      ],
    }],
    {
      target_size: 2,
      entry_rank: 2,
      exit_rank: 3,
      minimum_residence_months: 3,
      initial_snapshot: seed,
    }
  );
  assert.equal(advanced.snapshot_count, 2);
  assert.equal(advanced.snapshots[0].version_id, seed.version_id);
  assert.deepEqual(
    advanced.snapshots[1].members.map((row) => row.symbol),
    ["600001.SH", "600002.SH"]
  );
  assert.ok(
    advanced.snapshots[1].members.every((row) => row.tenure_months === 2)
  );
});

test("dynamic opportunity pool cannot silently change training membership", () => {
  const snapshot = buildDynamicOpportunityPoolSnapshot(
    { results: [{ symbol: "600601.SH", final_score: 88 }, { symbol: "000001.SZ", final_score: 75 }] },
    { as_of: "2026-07-24", limit: 1 }
  );
  assert.equal(snapshot.candidate_count, 1);
  assert.equal(snapshot.candidates[0].symbol, "600601.SH");
  assert.equal(snapshot.training_membership_effect, "none_until_scheduled_core_rebalance");
});

test("qualified out-of-universe inference is allowed but confidence is reduced", () => {
  const core = buildCoreResearchPoolSnapshot([eligible("600001.SH")], {
    as_of: "2026-07-24",
    target_size: 1
  });
  const policy = resolveInferenceUniversePolicy(
    "600601.SH",
    core,
    { history_rows: 900, data_quality_score: 95, distribution_drift_score: 0.1 },
    { out_of_universe_multiplier: 0.65 }
  );
  assert.equal(policy.out_of_universe, true);
  assert.equal(policy.ml_prediction_allowed, true);
  assert.equal(policy.confidence_multiplier, 0.65);
});

test("insufficient or drifted out-of-universe candidate becomes scanner-only", () => {
  const policy = resolveInferenceUniversePolicy(
    "600601.SH",
    { version_id: "core-test", members: [] },
    { history_rows: 80, data_quality_score: 95, distribution_drift_score: 0.8 }
  );
  assert.equal(policy.ml_prediction_allowed, false);
  assert.equal(policy.scanner_only, true);
  assert.equal(policy.confidence_multiplier, 0);
  assert.ok(policy.reasons.includes("insufficient_history"));
  assert.ok(policy.reasons.includes("distribution_drift_too_high"));
});

test("out-of-core ML requires explicit distribution-drift evidence when requested", () => {
  const core = buildCoreResearchPoolSnapshot([eligible("600001.SH")], {
    as_of: "2026-07-24",
    target_size: 1
  });
  const missing = resolveInferenceUniversePolicy(
    "600601.SH",
    core,
    { history_rows: 500, data_quality_score: 95 },
    { require_distribution_drift_score: true }
  );
  assert.equal(missing.ml_prediction_allowed, false);
  assert.equal(missing.evidence.distribution_drift_score, null);
  assert.ok(missing.reasons.includes("distribution_drift_unavailable"));

  const measured = resolveInferenceUniversePolicy(
    "600601.SH",
    core,
    { history_rows: 500, data_quality_score: 95, distribution_drift_score: 0.2 },
    { require_distribution_drift_score: true }
  );
  assert.equal(measured.ml_prediction_allowed, true);
  assert.equal(measured.out_of_universe, true);
});
