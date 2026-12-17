const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  chronologicalSplit,
  splitTrainWithInnerValidation,
  regressionMetrics,
  directionMetrics,
  fitLinearCalibration,
  benchmarkSimpleBaselines,
  buildMlQualityGate,
  buildLeakageCheck,
  aggregateFeatureImportance,
  getTopFeaturesFromImportance,
  compactMlAlphaOutput
} = require("./ml_alpha_engine");
const { computePortfolioWeights } = require("./ml_alpha_portfolio");
const {
  buildMlFeatureMatrix,
  futureReturnLabel,
  resolveMlTrainingPolicy,
  resolveTrainingFeatureNames
} = require("./ml_feature_builder");

function makeTrendBars(n = 200, start = 10) {
  const bars = [];
  for (let i = 0; i < n; i += 1) {
    const close = start + i * 0.05 + Math.sin(i / 7) * 0.1;
    bars.push({
      date: `2024-01-${String((i % 28) + 1).padStart(2, "0")}`,
      open: close - 0.02,
      high: close + 0.05,
      low: close - 0.05,
      close,
      volume: 1_000_000 + (i % 5) * 50_000
    });
  }
  return bars;
}

describe("ml_feature_builder", () => {
  it("labels future_return_5d without look-ahead", () => {
    const closes = [10, 10.5, 11, 11.2, 11.5, 12];
    assert.equal(futureReturnLabel(closes, 0, 5), 0.2);
  });

  it("does not backfill current PE/PB into historical rows by default", () => {
    const bars = makeTrendBars(200);
    const matrix = buildMlFeatureMatrix(bars, {
      fundamentals: { pe: 20, pb: 3 },
      historical_training_use_fundamentals: false
    });
    assert.ok(matrix.n_rows >= 50);
    assert.equal(matrix.degraded, false);
    assert.deepEqual(matrix.missing_features, []);
    assert.ok(
      matrix.excluded_features_by_policy.includes(
        "fundamentals_excluded_without_point_in_time_history"
      )
    );
    for (const row of matrix.rows) {
      assert.equal(row.pe, null);
      assert.equal(row.pb, null);
    }
    assert.ok(!matrix.training_feature_names.includes("pe"));
    assert.ok(!matrix.training_feature_names.includes("pb"));
  });

  it("excludes sentiment from training features by default", () => {
    const bars = makeTrendBars(200);
    const matrix = buildMlFeatureMatrix(bars, {
      headlines: [{ title: "利好", date: bars[150].date }],
      historical_training_use_sentiment: false
    });
    assert.equal(matrix.degraded, false);
    assert.ok(
      matrix.excluded_features_by_policy.includes(
        "sentiment_excluded_without_point_in_time_history"
      )
    );
    assert.ok(!matrix.training_feature_names.includes("sentiment_score"));
    for (const row of matrix.rows) {
      assert.equal(row.sentiment_score, null);
    }
  });

  it("distinguishes causal policy exclusions from required-feature degradation", () => {
    const matrix = buildMlFeatureMatrix(makeTrendBars(200), {
      historical_training_use_fundamentals: true,
      historical_training_use_sentiment: false
    });
    assert.equal(matrix.degraded, true);
    assert.ok(matrix.missing_features.includes("historical_fundamentals_unavailable"));
    assert.ok(matrix.missing_features.includes("pe"));
    assert.ok(matrix.missing_features.includes("pb"));
    assert.ok(
      matrix.excluded_features_by_policy.includes(
        "sentiment_excluded_without_point_in_time_history"
      )
    );
  });

  it("uses scale-free v2 technical features while retaining legacy fields", () => {
    const bars = makeTrendBars(220, 10);
    const scaledBars = bars.map((bar) => ({
      ...bar,
      open: bar.open * 100,
      high: bar.high * 100,
      low: bar.low * 100,
      close: bar.close * 100
    }));
    const base = buildMlFeatureMatrix(bars, { skip_sentiment: true, feature_schema_version: "ml_features.v2" });
    const scaled = buildMlFeatureMatrix(scaledBars, { skip_sentiment: true, feature_schema_version: "ml_features.v2" });
    const a = base.rows.at(-1);
    const b = scaled.rows.at(-1);

    assert.equal(base.feature_schema_version, "ml_features.v2");
    assert.ok(base.legacy_technical_features.includes("macd_histogram"));
    assert.ok(!base.training_feature_names.includes("macd_histogram"));
    assert.ok(!base.training_feature_names.includes("rsi"));
    assert.ok(base.training_feature_names.includes("macd_histogram_atr"));
    for (const name of [
      "ema_spread",
      "price_to_ema20",
      "price_to_ema60",
      "ema20_slope_5",
      "ema60_slope_5",
      "rsi_centered",
      "macd_histogram_atr"
    ]) {
      assert.ok(Math.abs(a[name] - b[name]) < 1e-9, `${name} must be invariant to price scale`);
    }
    assert.ok(Math.abs(a.macd_histogram * 100 - b.macd_histogram) < 1e-6);
  });

  it("expresses RSI around neutral and exposes EMA trend state causally", () => {
    const bars = makeTrendBars(140, 20);
    const matrix = buildMlFeatureMatrix(bars, { warmup_bars: 80, skip_sentiment: true });
    const last = matrix.rows.at(-1);

    assert.ok(last.rsi_centered >= -1 && last.rsi_centered <= 1);
    assert.ok(last.rsi_overbought >= 0 && last.rsi_overbought <= 1);
    assert.ok(last.rsi_oversold >= 0 && last.rsi_oversold <= 1);
    assert.ok(last.price_to_ema20 > 0);
    assert.ok(last.ema20_slope_5 > 0);
    assert.ok(last.ema_trend_age > 0);
    assert.ok([-1, 0, 1].includes(last.ema_cross_event));
  });

  it("applies governed v2 feature parameters instead of silently using defaults", () => {
    const bars = makeTrendBars(220, 15);
    const baseline = buildMlFeatureMatrix(bars, {
      skip_sentiment: true,
      feature_schema_version: "ml_features.v2"
    });
    const tuned = buildMlFeatureMatrix(bars, {
      skip_sentiment: true,
      feature_schema_version: "ml_features.v2",
      feature_parameters: {
        ema_fast_period: 10,
        ema_slow_period: 30,
        slope_lookback: 3,
        trend_age_cap: 30,
        rsi_period: 9,
        atr_period: 10,
        macd_fast_period: 8,
        macd_slow_period: 21,
        macd_signal_period: 5,
        volatility_period: 10,
        volume_lookback: 10,
        momentum_period: 10
      }
    });

    assert.equal(tuned.feature_parameters.ema_fast_period, 10);
    assert.equal(tuned.feature_parameters.ema_slow_period, 30);
    assert.equal(tuned.feature_parameters.rsi_period, 9);
    assert.notEqual(tuned.rows.at(-1).price_to_ema20, baseline.rows.at(-1).price_to_ema20);
    assert.ok(tuned.rows.some((row, index) =>
      Math.abs(row.momentum_20 - baseline.rows[index].momentum_20) > 1e-9
    ));
    assert.notEqual(tuned.rows.at(-1).macd_histogram_atr, baseline.rows.at(-1).macd_histogram_atr);
  });
});

describe("training policy", () => {
  it("defaults to no fundamentals and no sentiment in training", () => {
    const policy = resolveMlTrainingPolicy({});
    assert.equal(policy.historical_training_use_fundamentals, false);
    assert.equal(policy.historical_training_use_sentiment, false);
    assert.equal(policy.feature_schema_version, "ml_features.v1");
    const names = resolveTrainingFeatureNames(policy);
    assert.ok(names.includes("multimodal_fused"));
    assert.ok(!names.includes("pe"));
    assert.ok(!names.includes("sentiment_score"));
  });
});

describe("chronologicalSplit", () => {
  it("creates non-overlapping train/val/test with embargo", () => {
    const split = chronologicalSplit(300, { train_pct: 0.6, val_pct: 0.2, embargo_rows: 5 });
    assert.equal(split.usable, true);
    const trainMax = Math.max(...split.train);
    const valMin = Math.min(...split.validation);
    const valMax = Math.max(...split.validation);
    const testMin = Math.min(...split.test);
    assert.ok(trainMax + 5 < valMin);
    assert.ok(valMax + 5 < testMin);
    assert.equal(split.shuffle_used, false);
  });

  it("purges by max label forward horizon and keeps embargo separate", () => {
    const split = chronologicalSplit(400, {
      train_pct: 0.6,
      val_pct: 0.2,
      embargo_rows: 3,
      max_label_forward_horizon: 7,
      purge_rows: 2
    });
    assert.equal(split.usable, true);
    assert.equal(split.schema_version, "ml_split.v2");
    assert.equal(split.purge_rows, 7);
    assert.equal(split.embargo_rows, 3);
    assert.equal(split.max_label_forward_horizon, 7);
    assert.equal(split.leakage_check.purge_covers_label_horizon, true);
    assert.equal(split.leakage_check.embargo_separate_from_purge, true);
    assert.equal(split.leakage_check.train_label_end_strictly_before_validation, true);
    assert.equal(split.leakage_check.train_label_end_strictly_before_test, true);
    const trainMax = Math.max(...split.train);
    const valMin = Math.min(...split.validation);
    assert.ok(trainMax + 7 < valMin);
  });
});

describe("splitTrainWithInnerValidation", () => {
  it("splits train block into inner train and validation with embargo", () => {
    const train = Array.from({ length: 100 }, (_, i) => i);
    const inner = splitTrainWithInnerValidation(train, { inner_val_pct: 0.2, embargo_rows: 5 });
    assert.equal(inner.usable, true);
    assert.ok(inner.train_n >= 20);
    assert.ok(inner.val_n >= 5);
    const trainMax = Math.max(...inner.train_inner);
    const valMin = Math.min(...inner.validation_inner);
    assert.ok(trainMax + 5 < valMin);
  });

  it("applies label-horizon purge on the inner validation boundary", () => {
    const train = Array.from({ length: 120 }, (_, i) => i);
    const inner = splitTrainWithInnerValidation(train, {
      inner_val_pct: 0.2,
      embargo_rows: 2,
      max_label_forward_horizon: 6
    });
    assert.equal(inner.usable, true);
    assert.equal(inner.purge_rows, 6);
    assert.equal(inner.embargo_rows, 2);
    assert.equal(inner.leakage_check.train_label_end_strictly_before_validation, true);
    const trainMax = Math.max(...inner.train_inner);
    const valMin = Math.min(...inner.validation_inner);
    assert.ok(trainMax + 6 < valMin);
  });
});

describe("explainability helpers", () => {
  it("uses pred_contrib direction and never raw feature sign", () => {
    const { buildPrimaryDrivers, buildExplainabilityCompact } = require("./ml_alpha_engine");
    const explainability = {
      available: true,
      local_latest: {
        available: true,
        method: "pred_contrib",
        contributions: [
          { feature: "momentum_20", feature_value: -0.5, contribution: 0.02, direction: "positive" },
          { feature: "rsi_centered", feature_value: 0.8, contribution: -0.01, direction: "negative" }
        ]
      }
    };
    const drivers = buildPrimaryDrivers([], { momentum_20: -0.5, rsi_centered: 0.8 }, explainability);
    assert.equal(drivers[0].direction, "positive");
    assert.equal(drivers[0].current_value, -0.5);
    assert.equal(drivers[1].direction, "negative");
    const compact = buildExplainabilityCompact({
      available: true,
      global: { top_features: ["a", "b"], unstable_features: ["c"] },
      local_latest: {
        available: true,
        prediction_date: "2024-06-01",
        predicted_return: 0.01,
        baseline_value: 0.002,
        contribution_sum: 0.008,
        reconstruction_error: 1e-12,
        top_positive_drivers: [{ feature: "momentum_20", contribution: 0.02 }],
        top_negative_drivers: [{ feature: "rsi_centered", contribution: -0.01 }],
        contributions: Array.from({ length: 40 }, (_, i) => ({ feature: `f${i}`, contribution: 0.001 }))
      }
    });
    assert.equal(compact.available, true);
    assert.ok(!("contributions" in compact.local_latest));
    assert.equal(compact.local_latest.top_positive_drivers.length, 1);
  });

  it("returns explicit unavailable reason instead of fake directions", () => {
    const { buildPrimaryDrivers, buildExplainabilityCompact } = require("./ml_alpha_engine");
    const drivers = buildPrimaryDrivers(
      [{ feature: "momentum_20", gain: 1, gain_pct: 1 }],
      { momentum_20: -1 },
      { available: false, reason: "pred_contrib_unsupported" }
    );
    assert.equal(drivers[0].direction, null);
    assert.equal(drivers[0].direction_unavailable_reason, "pred_contrib_unsupported");
    const compact = buildExplainabilityCompact({ available: false, reason: "pred_contrib_unsupported" });
    assert.equal(compact.available, false);
    assert.equal(compact.reason, "pred_contrib_unsupported");
  });
});

describe("regressionMetrics", () => {
  it("computes rmse mae r2", () => {
    const y = [0.01, 0.02, -0.01, 0.03];
    const pred = [0.012, 0.018, -0.008, 0.028];
    const m = regressionMetrics(y, pred);
    assert.ok(m.rmse > 0);
    assert.ok(m.mae > 0);
    assert.ok(m.r2 > 0.5);
  });
});

describe("directionMetrics", () => {
  it("computes direction accuracy and positive-class stats", () => {
    const y = [0.02, -0.01, 0.03, -0.02, 0.01];
    const pred = [0.01, 0.02, 0.01, -0.01, 0.005];
    const d = directionMetrics(y, pred);
    assert.equal(d.n, 5);
    assert.ok(Number.isFinite(d.direction_accuracy));
    assert.ok(Number.isFinite(d.precision_positive));
    assert.ok(Number.isFinite(d.hit_rate_when_pred_positive));
  });
});

describe("fitLinearCalibration", () => {
  it("fits affine map for multi_factor benchmark", () => {
    const x = [-1, -0.5, 0, 0.5, 1];
    const y = x.map((v) => 0.02 * v + 0.001);
    const cal = fitLinearCalibration(x, y);
    assert.equal(cal.usable, true);
    assert.ok(Math.abs(cal.a - 0.02) < 0.01);
  });
});

describe("benchmarkSimpleBaselines", () => {
  it("returns zero, mean, and momentum baselines on test split", () => {
    const bars = makeTrendBars(220);
    const matrix = buildMlFeatureMatrix(bars, { skip_sentiment: true });
    const split = chronologicalSplit(matrix.rows.length, { train_pct: 0.6, val_pct: 0.2, embargo_rows: 5 });
    const baselines = benchmarkSimpleBaselines(matrix, split);
    assert.equal(baselines.usable, true);
    assert.ok(baselines.zero_return.r2 != null);
    assert.ok(baselines.historical_mean_return.r2 != null);
    assert.ok(baselines.naive_momentum.r2 != null);
  });
});

describe("feature importance aggregate", () => {
  it("averages gain/split across windows", () => {
    const agg = aggregateFeatureImportance([
      [{ feature: "momentum_20", gain: 0.2, split: 10 }, { feature: "rsi", gain: 0.1, split: 5 }],
      [{ feature: "momentum_20", gain: 0.4, split: 12 }, { feature: "rsi", gain: 0.3, split: 8 }]
    ]);
    assert.equal(agg[0].feature, "momentum_20");
    assert.ok(agg[0].avg_gain > agg[1].avg_gain);
    assert.deepEqual(getTopFeaturesFromImportance(agg, 1), ["momentum_20"]);
  });
});

describe("portfolio weights", () => {
  it("equal weights sum to 1", () => {
    const members = [
      { ok: true, symbol: "A", predicted_return_5d: 0.01, quality_gate: { analytic_weight_eligible: true } },
      { ok: true, symbol: "B", predicted_return_5d: -0.02, quality_gate: { analytic_weight_eligible: true } }
    ];
    const w = computePortfolioWeights(members, "equal");
    assert.equal(w.A, 0.5);
    assert.equal(w.B, 0.5);
  });

  it("momentum weights favor positive forecasts", () => {
    const members = [
      { ok: true, symbol: "A", predicted_return_5d: 0.02, quality_gate: { analytic_weight_eligible: true } },
      { ok: true, symbol: "B", predicted_return_5d: 0.01, quality_gate: { analytic_weight_eligible: true } }
    ];
    const w = computePortfolioWeights(members, "momentum");
    assert.ok(w.A > w.B);
    assert.ok(Math.abs(w.A + w.B - 1) < 1e-6);
  });

  it("excludes rejected models from analytic weights", () => {
    const members = [
      { ok: true, symbol: "A", predicted_return_5d: 0.02, quality_gate: { analytic_weight_eligible: false } },
      { ok: true, symbol: "B", predicted_return_5d: 0.01, quality_gate: { analytic_weight_eligible: true } }
    ];
    assert.deepEqual(computePortfolioWeights(members, "equal"), { B: 1 });
  });
});

describe("ML quality gate", () => {
  const leakageCheck = {
    purge_covers_label_horizon: true,
    embargo_separate_from_purge: true,
    train_label_end_strictly_before_validation: true,
    train_label_end_strictly_before_test: true
  };

  it("rejects negative OOS R2 even when execution succeeds", () => {
    const gate = buildMlQualityGate({
      modelQualityScore: 0.325,
      testMetrics: { r2: -0.218, direction_accuracy: 0.46 },
      validationMetrics: { r2: -0.05 },
      walkForward: { summary: { avg_test_r2: -0.4 } },
      benchmarkReport: { ml_beats_baselines: { zero_return: false, naive_momentum: false } },
      leakageCheck
    });
    assert.equal(gate.execution_status, "succeeded");
    assert.equal(gate.quality_status, "rejected");
    assert.equal(gate.accepted, false);
    assert.equal(gate.research_ranking_eligible, false);
    assert.equal(gate.backtest_decision_eligible, false);
    assert.ok(gate.validation_failures.includes("test_r2_not_positive"));
  });

  it("accepts only complete positive shadow evidence while keeping decisions disabled", () => {
    const gate = buildMlQualityGate({
      modelQualityScore: 0.62,
      testMetrics: { r2: 0.08, direction_accuracy: 0.56 },
      validationMetrics: { r2: 0.05 },
      walkForward: { summary: { avg_test_r2: 0.03 } },
      benchmarkReport: { ml_beats_baselines: { zero_return: true, historical_mean_return: true, naive_momentum: true } },
      leakageCheck
    });
    assert.equal(gate.quality_status, "accepted_shadow");
    assert.equal(gate.research_ranking_eligible, true);
    assert.equal(gate.backtest_decision_eligible, false);
    assert.equal(gate.live_or_paper_execution_eligible, false);
  });

  it("does not accept a model when leakage evidence is missing", () => {
    const gate = buildMlQualityGate({
      modelQualityScore: 0.62,
      testMetrics: { r2: 0.08, direction_accuracy: 0.56 },
      validationMetrics: { r2: 0.05 },
      walkForward: { summary: { avg_test_r2: 0.03 } },
      benchmarkReport: { ml_beats_baselines: { zero_return: true } },
      leakageCheck: {}
    });
    assert.equal(gate.quality_status, "insufficient_evidence");
    assert.equal(gate.accepted, false);
    assert.ok(gate.missing_evidence.includes("leakage_check_missing:purge_covers_label_horizon"));
  });
});

describe("buildLeakageCheck", () => {
  it("reports disabled fundamentals and sentiment in training", () => {
    const cfg = resolveMlTrainingPolicy({});
    const matrix = buildMlFeatureMatrix(makeTrendBars(200), {});
    const split = chronologicalSplit(matrix.rows.length, { embargo_rows: 5 });
    const check = buildLeakageCheck(cfg, matrix, split);
    assert.equal(check.uses_current_fundamentals_in_training, false);
    assert.equal(check.uses_recent_news_in_training, false);
    assert.equal(check.chronological_split, true);
    assert.equal(check.shuffle_used, false);
    assert.equal(check.embargo_rows, 5);
  });
});

describe("compactMlAlphaOutput", () => {
  it("retains auditable dataset, feature-schema, and provider evidence", () => {
    const compact = compactMlAlphaOutput({
      ok: true,
      symbol: "600601.SH",
      date_range: { start_date: "2025-01-01", end_date: "2026-01-01" },
      data_source: "tushare",
      price_semantics: "adjusted",
      data_quality: { score: 100, grade: "A" },
      n_rows: 200,
      feature_matrix_meta: {
        feature_schema_version: "ml_features.v2",
        forward_horizon: 5,
        warmup_bars: 80,
        degraded: false,
        missing_features: [],
        excluded_features_by_policy: ["sentiment_excluded_without_point_in_time_history"],
        training_feature_names: ["ema_spread", "macd_histogram_atr"],
        legacy_technical_features: ["rsi", "macd_histogram"],
        training_policy: { historical_training_use_sentiment: false }
      },
      prediction_report: {
        symbol: "600601.SH",
        predicted_return_5d: 0.01,
        model_quality_score: 0.4,
        confidence: 0.4,
        primary_drivers: [],
        explainability_compact: { available: false, reason: "test" },
        metrics: {},
        direction_metrics: {},
        benchmark: {},
        leakage_check: {},
        walk_forward_summary: {},
        degraded: false
      },
      ml_experiment: {
        schema_version: "ml_experiment.v1",
        experiment_id: "ml_alpha:600601.SH",
        run_id: "run-1",
        registry_status: "experimental",
        dataset: { source: "tushare", dataset_hash: "dataset-1" },
        feature_schema: {
          version: "ml_features.v2",
          feature_names: ["ema_spread", "macd_histogram_atr"],
          schema_hash: "schema-1"
        },
        label: { name: "future_return_5d", forward_horizon: 5 },
        model: { family: "lightgbm_regressor", parameter_hash: "parameter-1" },
        metrics: { OOS: { r2: -0.1, rmse: 0.2, n: 40 } },
        split_protocol: {},
        warnings: [],
        provenance: { engine: "Gabriella" }
      }
    });

    assert.equal(compact.data_source, "tushare");
    assert.equal(compact.feature_matrix_meta.feature_schema_version, "ml_features.v2");
    assert.deepEqual(compact.feature_matrix_meta.training_feature_names, [
      "ema_spread",
      "macd_histogram_atr"
    ]);
    assert.equal(compact.ml_experiment.dataset.dataset_hash, "dataset-1");
    assert.equal(compact.ml_experiment.feature_schema.schema_hash, "schema-1");
    assert.equal(compact.degraded, false);
  });
});
