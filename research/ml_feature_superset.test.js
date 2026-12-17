"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildMlFeatureSupersetMatrix,
  projectTrainingFeatureMatrix,
  FEATURE_SUPERSET_SCHEMA_VERSION,
  VALIDATED_FEATURE_SCHEMA_VERSION,
  FEATURE_SCHEMA_VERSION,
  LEGACY_V1_CORE_FEATURE_NAMES,
  CORE_FEATURE_NAMES
} = require("./ml_feature_builder");

function syntheticBars(count = 140) {
  const bars = [];
  for (let i = 0; i < count; i += 1) {
    const close = 10 + i * 0.05 + Math.sin(i / 7) * 0.2;
    bars.push({
      date: `2024-01-${String((i % 28) + 1).padStart(2, "0")}`,
      open: close - 0.05,
      high: close + 0.1,
      low: close - 0.1,
      close,
      volume: 1_000_000 + i * 1000
    });
  }
  return bars;
}

test("superset matrix contains both v1 and v2 training columns", () => {
  const matrix = buildMlFeatureSupersetMatrix(syntheticBars(), { skip_sentiment: true });
  assert.equal(matrix.feature_schema_version, FEATURE_SUPERSET_SCHEMA_VERSION);
  assert.ok(matrix.usable, matrix.reason);
  const sample = matrix.rows[0];
  for (const feature of LEGACY_V1_CORE_FEATURE_NAMES) {
    assert.ok(feature in sample, `missing v1 feature ${feature}`);
  }
  for (const feature of CORE_FEATURE_NAMES) {
    assert.ok(feature in sample, `missing v2 feature ${feature}`);
  }
});

test("v1 and v2 projections reference the same superset rows", () => {
  const matrix = buildMlFeatureSupersetMatrix(syntheticBars(), { skip_sentiment: true });
  const v1 = projectTrainingFeatureMatrix(matrix, LEGACY_V1_CORE_FEATURE_NAMES.concat(
    "bull_prob", "sideways_prob", "high_vol_prob", "multimodal_fused"
  ));
  const v2 = projectTrainingFeatureMatrix(matrix, CORE_FEATURE_NAMES.concat(
    "bull_prob", "sideways_prob", "high_vol_prob", "multimodal_fused"
  ));
  assert.equal(v1.projected_from_superset, true);
  assert.equal(v2.projected_from_superset, true);
  assert.equal(v1.source_feature_schema_version, FEATURE_SUPERSET_SCHEMA_VERSION);
  assert.notEqual(v1.training_feature_names, v2.training_feature_names);
  assert.equal(v1.rows, matrix.rows);
  assert.equal(v2.rows, matrix.rows);
});
