const fs = require("fs");
const path = require("path");
const { runtimePath } = require("../runtime_paths");
const { readJson, writeJsonAtomic, updateJsonAtomic } = require("../atomic_json_store");

const INDEX_SCHEMA = "ecology_snapshot_index.v1";

function paths() {
  return {
    index: runtimePath("ecology", "index.json"),
    snapshots: runtimePath("ecology", "snapshots", ".keep"),
    routes: runtimePath("ecology", "routes", ".keep")
  };
}

function summary(ecology, route) {
  return {
    snapshot_id: ecology.snapshot_id,
    snapshot_hash: ecology.snapshot_hash,
    as_of: ecology.as_of,
    state: ecology.state,
    confidence: ecology.confidence,
    dimension_status: Object.fromEntries(Object.entries(ecology.dimensions || {}).map(([key, value]) => [key, {
      status: value.status, direction: value.direction, score: value.score, confidence: value.confidence
    }])),
    decision_id: route?.route_decision?.decision_id || null,
    selected_strategy_id: route?.route_decision?.selected_strategy_id || null,
    shadow_only: true
  };
}

function persistEcologySnapshot(ecology, route) {
  if (!ecology?.snapshot_id || !ecology?.snapshot_hash) throw new Error("ecology snapshot identity required");
  const p = paths();
  const snapshotPath = path.join(path.dirname(p.snapshots), `${ecology.snapshot_id}.json`);
  const decision = route?.route_decision || null;
  const routePath = decision?.decision_id ? path.join(path.dirname(p.routes), `${decision.decision_id}.json`) : null;
  if (!fs.existsSync(snapshotPath)) writeJsonAtomic(snapshotPath, { ecology, strategy_router: route });
  if (routePath && !fs.existsSync(routePath)) writeJsonAtomic(routePath, decision);
  const row = summary(ecology, route);
  updateJsonAtomic(p.index, { schema: INDEX_SCHEMA, snapshots: [] }, (index) => {
    index.schema = INDEX_SCHEMA;
    index.snapshots = (index.snapshots || []).filter((item) => item.snapshot_id !== row.snapshot_id);
    index.snapshots.unshift(row);
    index.snapshots = index.snapshots.slice(0, 250);
    return index;
  });
  return row;
}

function listEcologySnapshots({ limit = 30, cursor = 0 } = {}) {
  const index = readJson(paths().index, { schema: INDEX_SCHEMA, snapshots: [] });
  const start = Math.max(0, Number(cursor) || 0);
  const size = Math.max(1, Math.min(100, Number(limit) || 30));
  const rows = (index.snapshots || []).slice(start, start + size);
  return { schema: INDEX_SCHEMA, snapshots: rows, total: (index.snapshots || []).length,
    next_cursor: start + size < (index.snapshots || []).length ? start + size : null };
}

function readEcologySnapshot(snapshotId) {
  if (!/^eco-[a-f0-9]{16}$/.test(String(snapshotId || ""))) return null;
  return readJson(path.join(path.dirname(paths().snapshots), `${snapshotId}.json`), null);
}

function listStrategyRoutes({ limit = 30, cursor = 0 } = {}) {
  const page = listEcologySnapshots({ limit, cursor });
  return { ...page, schema: "strategy_route_index.v1", routes: page.snapshots.map((row) => ({
    decision_id: row.decision_id, ecology_snapshot_id: row.snapshot_id, as_of: row.as_of,
    selected_strategy_id: row.selected_strategy_id, confidence: row.confidence, shadow_only: true
  })).filter((row) => row.decision_id), snapshots: undefined };
}

function readStrategyRoute(decisionId) {
  if (!/^[a-f0-9]{64}$/.test(String(decisionId || ""))) return null;
  return readJson(path.join(path.dirname(paths().routes), `${decisionId}.json`), null);
}

module.exports = {
  INDEX_SCHEMA, persistEcologySnapshot, listEcologySnapshots, readEcologySnapshot,
  listStrategyRoutes, readStrategyRoute
};
