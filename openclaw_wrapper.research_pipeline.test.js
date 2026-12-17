const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawnSync } = require("child_process");

const manifest = require("./manifest.json");
const skill = require("./openclaw.skill.json");
const { buildCliArgs } = require("./openclaw_wrapper");

const ROOT = __dirname;
const WRAPPER = path.join(ROOT, "openclaw_wrapper.js");

const RESEARCH_PIPELINE_TOOLS = [
  "research_pipeline_register",
  "research_pipeline_list",
  "research_pipeline_run",
  "research_pipeline_promote",
  "research_pipeline_experiments",
  "research_pipeline_snapshot",
  "research_pipeline_review",
  "research_pipeline_incubate",
  "research_pipeline_incubation_review",
  "research_pipeline_decay_review",
  "research_pipeline_retire"
];

function runWrapper(toolName, argsObj) {
  return spawnSync(process.execPath, [WRAPPER, toolName, JSON.stringify(argsObj || {})], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120000
  });
}

function parseInnerJson(stdout) {
  const marker = stdout.indexOf('{"ok"');
  if (marker >= 0) return JSON.parse(stdout.slice(marker));
  const alt = stdout.indexOf("{\n  \"ok\"");
  if (alt >= 0) return JSON.parse(stdout.slice(alt));
  throw new Error(`no JSON payload in stdout: ${stdout.slice(0, 200)}`);
}

describe("openclaw_wrapper research_pipeline", () => {
  it("manifest tools match openclaw.skill.json tool names", () => {
    const skillNames = new Set(skill.tools.map((t) => t.name));
    for (const name of manifest.tools) {
      assert.ok(skillNames.has(name), `manifest tool missing from skill schema: ${name}`);
    }
    assert.equal(manifest.tools.length, skill.tools.length);
  });

  it("research_pipeline tools declared in manifest, skill, and wrapper", () => {
    const manifestSet = new Set(manifest.tools);
    const skillSet = new Set(skill.tools.map((t) => t.name));
    for (const name of RESEARCH_PIPELINE_TOOLS) {
      assert.ok(manifestSet.has(name), `${name} missing from manifest.json`);
      assert.ok(skillSet.has(name), `${name} missing from openclaw.skill.json`);
      assert.doesNotThrow(() => buildCliArgs(name, sampleArgs(name)), `${name} not routed in wrapper`);
    }
  });

  it("buildCliArgs maps research_pipeline tools to index.js argv", () => {
    assert.deepEqual(buildCliArgs("research_pipeline_list", {}), ["research-pipeline", "list"]);
    assert.deepEqual(buildCliArgs("research_pipeline_review", { hypothesis_id: "HYP_TEST_001" }), [
      "research-pipeline",
      "review",
      "HYP_TEST_001"
    ]);
    const seal = buildCliArgs("research_pipeline_review", {
      hypothesis_id: "HYP_TEST_001",
      action: "seal",
      experiment_id: "EXP_TEST_001",
      confirm: true,
      benchmark: "000300.SH",
      horizon_trading_days: 5
    });
    assert.equal(seal[0], "research-pipeline");
    assert.equal(seal[1], "review");
    assert.equal(JSON.parse(seal[3]).action, "seal");
    assert.deepEqual(
      buildCliArgs("research_pipeline_promote", {
        hypothesis_id: "HYP_TEST_001",
        experiment_id: "EXP_ABC123"
      }),
      ["research-pipeline", "promote", "HYP_TEST_001", "EXP_ABC123"]
    );
    assert.deepEqual(
      buildCliArgs("research_pipeline_run", {
        hypothesis_id: "HYP_TEST_001",
        symbol: "600519.SH",
        start_date: "2024-01-01",
        end_date: "2024-06-01"
      }),
      ["research-pipeline", "run", "HYP_TEST_001", "600519.SH", "2024-01-01", "2024-06-01"]
    );
    assert.deepEqual(
      buildCliArgs("research_pipeline_incubation_review", {
        hypothesis_id: "HYP_TEST_001",
        apply_retire: true
      }),
      ["research-pipeline", "incubation-review", "HYP_TEST_001", "--apply-retire"]
    );
    const registerCli = buildCliArgs("research_pipeline_register", {
      title: "test hypothesis",
      family: "unit_test"
    });
    assert.equal(registerCli[0], "research-pipeline");
    assert.equal(registerCli[1], "register");
    const payload = JSON.parse(registerCli[2]);
    assert.equal(payload.title, "test hypothesis");
    assert.equal(payload.family, "unit_test");
  });

  it("research_pipeline_list smoke via wrapper envelope", () => {
    const result = runWrapper("research_pipeline_list", {});
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.tool, "research_pipeline_list");
    const inner = parseInnerJson(envelope.stdout);
    assert.equal(inner.ok, true);
    assert.ok(Array.isArray(inner.hypotheses));
  });

  it("wrapper fails validation when hypothesis_id missing at runtime", () => {
    const result = runWrapper("research_pipeline_review", {});
    assert.notEqual(result.status, 0);
    const errPayload = JSON.parse(result.stderr);
    assert.equal(errPayload.ok, false);
    assert.match(errPayload.error, /hypothesis_id/i);
  });

  it("wrapper refuses to seal without explicit human confirmation", () => {
    const result = runWrapper("research_pipeline_review", {
      hypothesis_id: "HYP_TEST_001",
      experiment_id: "EXP_TEST_001",
      action: "seal"
    });
    assert.notEqual(result.status, 0);
    const errPayload = JSON.parse(result.stderr);
    assert.equal(errPayload.ok, false);
    assert.match(errPayload.error, /confirm=true/i);
  });
});

function sampleArgs(toolName) {
  switch (toolName) {
    case "research_pipeline_register":
      return { title: "t", family: "f" };
    case "research_pipeline_list":
      return {};
    case "research_pipeline_run":
      return { hypothesis_id: "HYP_SAMPLE_001", symbol: "600519.SH" };
    case "research_pipeline_promote":
    case "research_pipeline_incubate":
      return { hypothesis_id: "HYP_SAMPLE_001", experiment_id: "EXP_SAMPLE_001" };
    case "research_pipeline_experiments":
      return { hypothesis_id: "HYP_SAMPLE_001" };
    case "research_pipeline_snapshot":
      return { snapshot_id: "SNP_SAMPLE_001" };
    case "research_pipeline_incubation_review":
    case "research_pipeline_decay_review":
    case "research_pipeline_review":
    case "research_pipeline_retire":
      return { hypothesis_id: "HYP_SAMPLE_001" };
    default:
      return {};
  }
}
