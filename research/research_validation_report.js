/**
 * Statistical validation report — governance artifact for alpha research hardening.
 */
const fs = require("fs");
const path = require("path");
const { writeJsonAtomic } = require("../atomic_json_store");
const { runtimePath } = require("../runtime_paths");
const config = require("../config.json");
const { evaluateFactorAcceptance } = require("./factor_acceptance_gate");
const { computeResearchQualityScore } = require("./research_quality_score");
const factor_lineage = require("./factor_lineage");
const feature_correlation = require("./feature_correlation");

const REPORT_PATH = runtimePath("reports", "research_validation_report.json");
const BANNER = "BACKTEST / RESEARCH ONLY";

function round(v, d = 4) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(d));
}

function auditFactorLeakage(bars, factorValues) {
  const warnings = [];
  const n = Math.min(bars.length, factorValues.length);
  let nullWarmup = 0;
  for (let i = 0; i < n; i += 1) {
    if (factorValues[i] == null || !Number.isFinite(factorValues[i])) nullWarmup += 1;
  }
  if (nullWarmup < 20) {
    warnings.push("factor_warmup_short: fewer than 20 null-leading bars");
  }
  return {
    causal_alignment: "factor[i] uses bars[0..i] only (by construction)",
    headline_mapping: "multimodal text arm uses resolveHeadlineBarIndex (next-bar for post-close/weekend)",
    warmup_null_bars: nullWarmup,
    warnings
  };
}

function assessSampleAdequacy(diag, gateCfg) {
  const n = Number(diag?.sample_size || 0);
  const minSamples = Number(gateCfg?.min_samples ?? config.factor_acceptance_gate?.min_samples ?? 30);
  return {
    sample_size: n,
    min_samples: minSamples,
    adequate: n >= minSamples,
    usable: diag?.usable !== false
  };
}

function assessFeatureRedundancy(featureCorr, gate) {
  const highPairs = featureCorr?.high_pairs || [];
  const collinear = (gate?.hard_rejection_reasons || gate?.rejection_reasons || []).filter((r) =>
    String(r).startsWith("collinear_with_")
  );
  return {
    high_pair_count: highPairs.length,
    top_pairs: highPairs.slice(0, 5),
    gate_collinearity_rejections: collinear
  };
}

function assessMultimodalStability(snapshot) {
  if (!snapshot) {
    return { enabled: false, usable: false, reason: "no_multimodal_snapshot" };
  }
  const norm = snapshot.normalized_arms || snapshot.arms || {};
  const arms = ["technical", "microstructure", "event", "text_sentiment", "text"];
  const armStats = {};
  for (const key of arms) {
    const v = norm[key];
    if (v == null || !Number.isFinite(v)) {
      armStats[key] = { present: false };
    } else {
      armStats[key] = { present: true, value: round(v, 4) };
    }
  }
  return {
    enabled: true,
    normalization_mode: snapshot.normalization_mode || "unknown",
    arm_stats: armStats,
    usable: Object.values(armStats).some((s) => s.present)
  };
}

function buildResearchValidationReport(input = {}) {
  const bars = input.bars || [];
  const factorStyle = input.factor_style || "scanner";
  const horizon = Number(input.forward_horizon || config.alpha_research?.forward_horizon || 5);
  const arCfg = input.config || config.alpha_research || {};

  const { values: factorValues, lineage } = factor_lineage.resolveFactorWithLineage(bars, factorStyle, {
    forward_horizon: horizon
  });

  const { runAlphaResearchBundle } = require("./index");
  const bundle = input.bundle || runAlphaResearchBundle(bars, factorValues, {
    forward_horizon: horizon,
    config: arCfg,
    factor_style: factorStyle,
    factor_lineage: lineage
  });

  const momentum = require("./factor_lab").momentumFactor20(bars);
  const scanF = require("./factor_lab").buildScannerStyleFactorInput(bars);
  const featureCorr = feature_correlation.correlationMatrix({
    primary: factorValues.map((v) => (v === null ? NaN : v)),
    momentum20: momentum.map((v) => (v === null ? NaN : v)),
    scanner_style: scanF.map((v) => (v === null ? NaN : v))
  });

  const gate = evaluateFactorAcceptance({
    factor_name: factorStyle,
    factor_diagnostics: bundle.factor_diagnostics,
    rolling_ic: bundle.rolling_ic,
    robustness: bundle.robustness,
    overfit: bundle.overfit,
    decay: bundle.decay,
    purged_cv: bundle.purged_cv,
    feature_correlation: featureCorr
  });

  const dataQualityScore = input.data_quality?.score ?? input.data_quality ?? null;
  const rqs = computeResearchQualityScore(bundle, gate, { score: dataQualityScore });

  const report = {
    banner: BANNER,
    advice: "NOT FINANCIAL ADVICE",
    simulation_only: true,
    not_financial_advice: true,
    constraints: {
      backtest_research_only: true,
      no_real_trading: true,
      no_broker_api: true,
      no_api_key_auto_orders: true,
      no_lookahead: true,
      factors_causal: true
    },
    generated_at: new Date().toISOString(),
    symbol: input.symbol || null,
    factor_style: factorStyle,
    forward_horizon: horizon,
    factor_lineage: bundle.factor_lineage || lineage,
    factor_leakage_checks: auditFactorLeakage(bars, factorValues),
    train_test_divergence: bundle.overfit || null,
    regime_dependency: bundle.regime_stratified || null,
    feature_redundancy: assessFeatureRedundancy(featureCorr, gate),
    sample_adequacy: assessSampleAdequacy(bundle.factor_diagnostics, gate),
    decay_stability: bundle.decay || null,
    ic_stability: bundle.rolling_ic || null,
    multimodal_stability: assessMultimodalStability(input.multimodal_snapshot),
    factor_acceptance: gate,
    feature_correlation: {
      high_pairs: featureCorr.high_pairs,
      n_bars: featureCorr.n_bars
    },
    research_quality_score: rqs.score,
    research_quality_components: rqs.components,
    warnings: [
      ...(bundle.regime_stratified?.warnings || []),
      ...(auditFactorLeakage(bars, factorValues).warnings || [])
    ]
  };

  return report;
}

function writeResearchValidationReport(report, outPath = REPORT_PATH) {
  writeJsonAtomic(outPath, report);
  return outPath;
}

async function runResearchValidation(options = {}) {
  const cfg = config.research_validation || {};
  const symbol = options.symbol || cfg.symbol || config.default_symbols?.[0] || "600519.SH";
  const { loadBarsSession } = require("./bars_session");
  const { resolveAlphaResearchWindow } = require("../data_provider");
  const dr = resolveAlphaResearchWindow(options.start_date, options.end_date);
  const session = options.barsSession || (await loadBarsSession({
    symbol,
    startDate: dr.startDate,
    endDate: dr.endDate,
    useCase: "backtest"
  }));
  const report = buildResearchValidationReport({
    symbol,
    bars: session.bars,
    data_quality: session.quality,
    factor_style: options.factor_style || "scanner",
    forward_horizon: options.forward_horizon
  });
  report.bars_session = {
    key: session.key,
    bar_count: session.bars.length,
    source: session.source
  };
  const outPath = writeResearchValidationReport(report, options.outPath || REPORT_PATH);
  return { report, outPath, session };
}

module.exports = {
  REPORT_PATH,
  buildResearchValidationReport,
  writeResearchValidationReport,
  runResearchValidation,
  auditFactorLeakage
};
