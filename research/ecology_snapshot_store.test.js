const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

describe("ecology snapshot store", () => {
  it("stores immutable detail and summary-first indexes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gabriella-ecology-"));
    process.env.ASHARE_RUNTIME_DIR = root;
    const store = require("./ecology_snapshot_store");
    const ecology = { snapshot_id: "eco-0123456789abcdef", snapshot_hash: "f".repeat(64), as_of: "2026-09-14T01:00:00Z",
      state: "mixed_noise", confidence: 55, dimensions: { market_breadth: { status: "available", direction: "neutral", score: 0, confidence: 55 } } };
    const decision = { decision_id: "a".repeat(64), selected_strategy_id: "multi_factor" };
    store.persistEcologySnapshot(ecology, { route_decision: decision });
    store.persistEcologySnapshot(ecology, { route_decision: decision });
    assert.equal(store.listEcologySnapshots().total, 1);
    assert.equal(store.readEcologySnapshot(ecology.snapshot_id).ecology.snapshot_hash, ecology.snapshot_hash);
    assert.equal(store.listStrategyRoutes().routes[0].selected_strategy_id, "multi_factor");
    assert.equal(store.readStrategyRoute(decision.decision_id).decision_id, decision.decision_id);
  });
});
