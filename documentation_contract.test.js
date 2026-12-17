const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = __dirname;

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

test("canonical framework manual tracks the current version and tool count", () => {
  const pkg = require("./package.json");
  const manifest = require("./openclaw.skill.json");
  const manual = read("docs/FRAMEWORK_MANUAL.md");
  const skill = read("SKILL.md");
  const expectedCount = manifest.tools.length;

  assert.match(manual, new RegExp(`v${pkg.version.replaceAll(".", "\\.")}`));
  assert.match(manual, new RegExp(`声明 \\*\\*${expectedCount} 个\\*\\*可调用工具`));
  assert.match(skill, new RegExp(`\\*\\*${expectedCount} tools\\*\\*`));
});

test("the manual is discoverable in the repository documentation", () => {
  const readme = read("README.md");

  assert.match(readme, /docs\/FRAMEWORK_MANUAL\.md/);
});

test("Gabriella operating protocol is discoverable and preserves holding boundaries", () => {
  const skill = read("SKILL.md");
  const manual = read("docs/FRAMEWORK_MANUAL.md");
  const protocol = read("docs/AGENT_OPERATING_PROTOCOL.md");

  assert.match(skill, /docs\/AGENT_OPERATING_PROTOCOL\.md/);
  assert.match(manual, /docs\/AGENT_OPERATING_PROTOCOL\.md/);
  assert.match(protocol, /human_ledger.*事实入口/s);
  assert.match(protocol, /reconcile_positions\(apply=false\)/);
  assert.match(protocol, /明确授权后才能 reconcile_positions\(apply=true\)/);
  assert.match(protocol, /单股研究不得默认调用 `position_advice`/);
  assert.match(protocol, /满足用户问题后立即停止/);
});

test("machine-readable operating routes use declared tools and guard mutations", () => {
  const manifest = require("./openclaw.skill.json");
  const protocol = require("./config/agent_operating_protocol.json");
  const declared = new Set(manifest.tools.map((tool) => tool.name));
  const referenced = new Set();

  for (const intent of Object.values(protocol.intents)) {
    for (const key of ["minimum_chain", "conditional_next", "allowed_tools", "forbidden_default_tools"]) {
      for (const tool of intent[key] || []) referenced.add(tool);
    }
  }
  for (const tool of referenced) assert.ok(declared.has(tool), `undeclared tool in operating protocol: ${tool}`);

  assert.equal(protocol.fact_sources.real_human_fills, "human_ledger");
  assert.equal(protocol.fact_sources.research_position_mirror, "paper_state");
  assert.equal(protocol.intents.real_position_review.forced_arguments.reconcile_positions.apply, false);
  assert.equal(protocol.intents.record_real_fill.requires_explicit_user_request, true);
  assert.equal(protocol.intents.paper_simulation.requires_explicit_user_request, true);
  assert.equal(protocol.stop_policy.continue_only_if_next_tool_fills_conclusion_changing_gap, true);
  assert.deepEqual(protocol.capability_source, ["openclaw.skill.json#tools", "wrapper_validation"]);
  assert.deepEqual(protocol.unavailable_tool_families, {},
    "research_pipeline_* is declared in the manifest as of v0.54.0");
});
