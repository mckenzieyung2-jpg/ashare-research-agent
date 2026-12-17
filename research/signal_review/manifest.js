"use strict";

const crypto = require("crypto");
const { inferCapture } = require("./normalize");

const CODE_REVISION = "signal_review.engine.v1";

function sha256(value) {
  return crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

function buildManifest(input, extra = {}) {
  const capture = extra.capture || inferCapture(input);
  const rawSnapshotHash = sha256({
    bars: input.bars || [],
    signals: input.signals || [],
    zones: input.zones || []
  });
  const configHash = sha256({
    code_revision: CODE_REVISION,
    price_basis: input.price_basis || null,
    label_config: input.label_config || null,
    mode: extra.mode || null
  });
  return {
    schema_version: "signal_review.review.v1",
    code_revision: CODE_REVISION,
    price_basis: input.price_basis || null,
    source: input.source || null,
    snapshot_id: input.snapshot_id || null,
    synthetic: input.synthetic === true,
    capture,
    tradable: extra.tradable === true,
    calendar_id: input.provenance && input.provenance.calendar_id ? input.provenance.calendar_id : null,
    adjustment_version: input.provenance && input.provenance.adjustment_version ? input.provenance.adjustment_version : null,
    raw_snapshot_hash: rawSnapshotHash,
    config_hash: configHash,
    run_id: extra.run_id || null,
    mode: extra.mode || null,
    as_of: extra.as_of || input.as_of || null,
    known_time_rule: "P0 is the close of the last completed daily bar at known_time. Forward horizons use the exchange calendar, not calendar days. Reference close is not a fill price.",
    execution_pnl: "not_computed_in_v1"
  };
}

module.exports = { CODE_REVISION, sha256, buildManifest };
