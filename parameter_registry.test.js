const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parameterHash, resolveParameterSet, buildCandidateParameterSet, transitionParameterSet, persistCandidateParameterSet, transitionParameterSetFile } = require("./parameter_registry");

test("parameter hashes are stable across object key order", () => {
  assert.equal(parameterHash({ b: 2, a: 1 }), parameterHash({ a: 1, b: 2 }));
});

test("runtime resolver auto-loads the validated multi_factor baseline", () => {
  const resolved = resolveParameterSet({ strategy: "multi_factor", symbol: "000783.SZ", market: "CN_A" });
  assert.equal(resolved.provenance.parameter_set_id, "multi_factor_cn_a_baseline_v1");
  assert.equal(resolved.provenance.parameter_set_status, "validated");
  assert.equal(resolved.parameters.buy_threshold, 65);
});

test("experimental sets require an explicit allow flag and retired sets are rejected", () => {
  const experimental = buildCandidateParameterSet({
    id: "exp",
    strategy: "multi_factor",
    symbol: "000783.SZ",
    parameters: { buy_threshold: 60 },
    status: "experimental"
  });
  const retired = { ...experimental, id: "old", status: "retired" };
  const registry = { schema_version: "1.0", parameter_sets: [experimental, retired] };
  assert.throws(() => resolveParameterSet({ registry, strategy: "multi_factor", parameterSetId: "exp" }), /allow_experimental/);
  assert.equal(resolveParameterSet({ registry, strategy: "multi_factor", parameterSetId: "exp", allowExperimental: true }).provenance.parameter_set_status, "experimental");
  assert.throws(() => resolveParameterSet({ registry, strategy: "multi_factor", parameterSetId: "old", allowExperimental: true }), /retired/);
});

test("status transitions require human review and retired sets cannot be resurrected", () => {
  const exp = buildCandidateParameterSet({ id: "candidate", strategy: "multi_factor", parameters: {}, status: "experimental" });
  const registry = { schema_version: "1.0", parameter_sets: [exp] };
  assert.throws(() => transitionParameterSet(registry, "candidate", "validated", {}), /reviewedBy/);
  const validated = transitionParameterSet(registry, "candidate", "validated", { reviewedBy: "researcher", reason: "WF gates reviewed", at: "2026-07-16T01:00:00.000Z" });
  assert.equal(validated.parameter_sets[0].status, "validated");
  const retired = transitionParameterSet(validated, "candidate", "retired", { reviewedBy: "researcher", reason: "superseded", at: "2026-07-16T02:00:00.000Z" });
  assert.throws(() => transitionParameterSet(retired, "candidate", "validated", { reviewedBy: "researcher", reason: "undo" }), /Invalid parameter transition/);
});

test("candidate persistence is atomic and validation requires reviewed outer holdout", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parameter-registry-"));
  const registryPath = path.join(dir, "registry.json");
  fs.writeFileSync(registryPath, JSON.stringify({ schema_version: "1.0", parameter_sets: [] }));
  const candidate = buildCandidateParameterSet({
    id: "candidate_outer",
    strategy: "multi_factor",
    parameters: { buy_threshold: 70 },
    validation: { promotion_gate_passed: true, outer_holdout: { role: "sealed_outer_holdout" } }
  });
  const saved = persistCandidateParameterSet(candidate, { registryPath, at: "2026-07-21T00:00:00.000Z" });
  assert.equal(saved.persisted, true);
  assert.equal(JSON.parse(fs.readFileSync(registryPath)).parameter_sets[0].status, "experimental");
  const promoted = transitionParameterSetFile("candidate_outer", "validated", {
    reviewedBy: "human-researcher", reason: "outer holdout reviewed", at: "2026-07-21T01:00:00.000Z"
  }, { registryPath });
  assert.equal(promoted.status, "validated");
  assert.equal(promoted.lifecycle[0].reviewed_by, "human-researcher");
  assert.equal(fs.existsSync(`${registryPath}.lock`), false);
});

test("file promotion refuses an experimental candidate without outer holdout evidence", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parameter-registry-"));
  const registryPath = path.join(dir, "registry.json");
  const candidate = buildCandidateParameterSet({ id: "weak", strategy: "multi_factor", parameters: {} });
  fs.writeFileSync(registryPath, JSON.stringify({ schema_version: "1.0", parameter_sets: [candidate] }));
  assert.throws(() => transitionParameterSetFile("weak", "validated", {
    reviewedBy: "human-researcher", reason: "approve"
  }, { registryPath }), /sealed outer holdout/);
});
