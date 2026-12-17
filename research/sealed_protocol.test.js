const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const {
  PROTOCOL_PATH,
  buildFrozenSplit,
  applyPrimaryGate
} = require("../scripts/run-monthly-pit-cross-sectional-sealed");

const protocol = JSON.parse(fs.readFileSync(PROTOCOL_PATH, "utf8"));

test("sealed protocol freezes v1 primary and v2 shadow roles", () => {
  assert.equal(protocol.primary_candidate, "v1_validated");
  assert.deepEqual(protocol.shadow_candidates, ["v2_lean"]);
  assert.equal(protocol.decision_policy.v2_shadow_cannot_replace_v1_in_this_review, true);
  assert.equal(protocol.decision_policy.result_must_not_trigger_automatic_registry_transition, true);
});

test("frozen split keeps development, purge, and sealed dates separate", () => {
  const rows = [];
  const start = new Date("2025-01-01T12:00:00Z");
  for (let index = 0; index < 500; index += 1) {
    const date = new Date(start.getTime() + index * 86_400_000)
      .toISOString()
      .slice(0, 10);
    rows.push({ date, symbol: "600001.SH" });
  }
  const localProtocol = JSON.parse(JSON.stringify(protocol));
  localProtocol.dates.development_signal_end = "2026-01-01";
  localProtocol.dates.sealed_signal_start = "2026-01-10";
  localProtocol.dates.sealed_signal_end = "2026-05-01";
  const split = buildFrozenSplit(rows, localProtocol);
  assert.ok(split.train_dates.at(-1) < split.validation_dates[0]);
  assert.ok(split.validation_dates.at(-1) < split.sealed_dates[0]);
  assert.equal(split.purge_dates, 5);
});

test("primary gate requires every preregistered check", () => {
  const pass = applyPrimaryGate(
    {
      date_count: 60,
      mean_daily_rank_ic: 0.03,
      median_daily_rank_ic: 0.01,
      positive_rank_ic_ratio: 0.6
    },
    {
      period_count: 10,
      cumulative_excess_return: 0.02,
      max_drawdown: -0.1
    },
    protocol
  );
  assert.equal(pass.passed, true);
  const fail = applyPrimaryGate(
    {
      date_count: 60,
      mean_daily_rank_ic: 0.03,
      median_daily_rank_ic: 0.01,
      positive_rank_ic_ratio: 0.6
    },
    {
      period_count: 10,
      cumulative_excess_return: -0.001,
      max_drawdown: -0.1
    },
    protocol
  );
  assert.equal(fail.passed, false);
  assert.equal(fail.checks.executable_cumulative_excess, false);
});
