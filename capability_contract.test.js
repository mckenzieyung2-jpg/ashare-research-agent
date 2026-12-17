const assert = require("node:assert/strict");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { describe, it } = require("node:test");

function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

describe("v0.54.0 capability contract", () => {
  const manifest = require("./manifest.json");
  const skill = require("./openclaw.skill.json");
  const snapshot = require("./config/capability_snapshot.json");

  it("keeps manifest, skill contract and snapshot on the same 48 tools", () => {
    const manifestTools = manifest.tools.slice().sort();
    const skillTools = skill.tools.map((row) => row.name).slice().sort();
    assert.equal(manifest.version, "0.54.0");
    assert.equal(manifestTools.length, 48);
    assert.deepEqual(skillTools, manifestTools);
    assert.equal(snapshot.version, manifest.version);
    assert.equal(snapshot.tool_count, manifestTools.length);
    assert.equal(snapshot.research_pipeline_tools, manifestTools.filter((name) => name.startsWith("research_pipeline_")).length);
  });

  it("detects stale capability hashes", () => {
    assert.equal(snapshot.manifest_sha256, sha("manifest.json"));
    assert.equal(snapshot.skill_contract_sha256, sha("openclaw.skill.json"));
    assert.equal(snapshot.wrapper_sha256, sha("openclaw_wrapper.js"));
  });

  it("keeps all research lifecycle tools wired through the wrapper", () => {
    const wrapper = fs.readFileSync("openclaw_wrapper.js", "utf8");
    for (const name of manifest.tools.filter((tool) => tool.startsWith("research_pipeline_"))) {
      assert.match(wrapper, new RegExp(`case ["']${name}["']`));
    }
  });
});
