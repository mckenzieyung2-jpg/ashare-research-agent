/**
 * Unified alpha-research entry: fresh dates, alpha_research data routing, multimodal + fundamentals.
 * Supports staged early-stop with partial_result diagnostics (never silent skips).
 */
const config = require("../config.json");
const { resolveSymbolBarsForRange, resolveAlphaResearchWindow } = require("../data_provider");
const { liquidityUsableRatio, shareVolumeUsableRatio, liquidityMetrics } = require("../bar_liquidity");
const factor_lab = require("./factor_lab");
const feature_correlation = require("./feature_correlation");
const { buildAlphaResearchFactorInput, fetchFundamentalsSnapshot, alphaMultimodalConfig } = require("./alpha_research_factors");
const { resolveFactorOrientation } = require("./factor_orientation");
const { evaluateFactorAcceptance } = require("./factor_acceptance_gate");
const { debugAlphaResearch } = require("./debug_log");
const { isStableVerdict } = require("./robustness");

function resolveEarlyStopConfig(options = {}) {
  const base = config.alpha_research?.early_stop || {};
  const o = options.early_stop || options.earlyStop || {};
  return {
    enabled: (o.enabled ?? base.enabled) !== false,
    min_data_quality_score: Number(o.min_data_quality_score ?? base.min_data_quality_score ?? 55),
    min_bars: Number(o.min_bars ?? base.min_bars ?? 80),
    min_liquidity_usable_ratio: Number(
      o.min_liquidity_usable_ratio ?? base.min_liquidity_usable_ratio ?? 0.5
    ),
    extremely_low_rank_ic: Number(o.extremely_low_rank_ic ?? base.extremely_low_rank_ic ?? 0.005),
    skip_purged_cv_on_weak_robustness: (o.skip_purged_cv_on_weak_robustness ?? base.skip_purged_cv_on_weak_robustness) !== false,
    skip_feature_correlation_on_weak_robustness:
      (o.skip_feature_correlation_on_weak_robustness ?? base.skip_feature_correlation_on_weak_robustness) !== false
  };
}

function buildFeatureCorrelationInputs(bars, factorBuild, factorValues, arCfg) {
  const momentum = factor_lab.momentumFactor20(bars);
  const volSurprise = factor_lab.volumeSurpriseFactor(bars);
  const mtfF = factor_lab.buildMtfStyleFactorInput(bars);
  const matrix = {
    momentum20: momentum.map((v) => (v === null ? NaN : v)),
    volume_surprise: volSurprise.map((v) => (v === null ? NaN : v)),
    mtf_style: mtfF.map((v) => (v === null ? NaN : v))
  };
  if (factorBuild.factor_mode === "scanner_multimodal_technical_primary") {
    const mmCfg = alphaMultimodalConfig({ alpha_research: arCfg });
    const inverted = factorBuild.factor_orientation?.inverted === true;
    const multimodal = {
      enabled: true,
      headlines: factorBuild.multimodal_snapshot ? [] : [],
      weights: mmCfg?.weights,
      regime_summary: factorBuild.regime_summary,
      ic_context: factorBuild.factor_orientation?.ic_context || null,
      normalization: mmCfg?.normalization,
      rolling_zscore_lookback: mmCfg?.rolling_zscore_lookback,
      rolling_zscore_clip: mmCfg?.rolling_zscore_clip
    };
    const rawTech = factor_lab.buildScannerStyleTechnicalFactorInput(bars);
    matrix.multimodal_fused = factor_lab
      .buildScannerStyleFactorInput(bars, { multimodal: { ...multimodal, headlines: [] } })
      .map((v) => (v === null ? NaN : v));
    if (!inverted) {
      matrix.raw_momentum = rawTech.map((v) => (v === null ? NaN : v));
    }
    matrix.oriented_primary = factorValues.map((v) => (v === null ? NaN : v));
  } else {
    matrix.primary = factorValues.map((v) => (v === null ? NaN : v));
    const techOnly = factor_lab.buildScannerStyleTechnicalFactorInput(bars);
    matrix.technical_scanner = techOnly.map((v) => (v === null ? NaN : v));
  }
  return feature_correlation.correlationMatrix(matrix);
}

function buildPartialReport(base, extra = {}) {
  const reason = extra.early_stop_reason || extra.error || "partial_result";
  const factorTearsheet = extra.factor_tearsheet || require("./factor_tearsheet").buildUnavailableFactorTearsheet(reason, {
    factor_style: base.factor_style,
    forward_horizon_days: extra.forward_horizon_days,
    bar_count: extra.bar_count
  });
  return {
    ok: extra.ok === true,
    partial_result: true,
    early_stop: extra.early_stop === true,
    early_stop_reason: extra.early_stop_reason || null,
    completed_stages: extra.completed_stages || [],
    skipped_stages: extra.skipped_stages || [],
    ...base,
    ...extra,
    factor_tearsheet: factorTearsheet
  };
}

function runAlphaResearchBundleStaged(bars, factorValues, options = {}) {
  const cfg = options.config || config.alpha_research || {};
  const horizon = Number(options.forward_horizon || 5);
  const completed = [];
  const skipped = [];
  const earlyCfg = resolveEarlyStopConfig({ early_stop: options.early_stop });
  const { resolveAlphaResearchConfig } = require("./config_resolve");
  const arCfg = resolveAlphaResearchConfig(cfg);
  const shared = { config: arCfg, winsorize: arCfg.winsorize_enabled && options.winsorize !== false };
  const factorStyle = options.factor_style || "scanner";
  const factor_lineage = require("./factor_lineage");
  const lineage =
    options.factor_lineage ||
    factor_lineage.lineageForStyle(factorStyle, { forward_horizon: horizon });
  const alpha_decay = require("./alpha_decay");
  const robustnessMod = require("./robustness");
  const overfit_checks = require("./overfit_checks");
  const { rollingIcProfile } = require("./rolling_ic");
  const { computeResearchQualityScore } = require("./research_quality_score");

  const diag = require("../factor_diagnostics").diagnoseBarsFactor(bars, factorValues, {
    forward_horizon_days: horizon
  });
  completed.push("factor_diagnostics");

  if (
    earlyCfg.enabled &&
    diag.usable &&
    Math.abs(Number(diag.rank_ic || 0)) < earlyCfg.extremely_low_rank_ic &&
    options.orientation?.orientation_unstable === true
  ) {
    skipped.push(
      { stage: "decay", reason: "rank_ic_extremely_low_and_orientation_unstable" },
      { stage: "robustness", reason: "rank_ic_extremely_low_and_orientation_unstable" },
      { stage: "overfit", reason: "rank_ic_extremely_low_and_orientation_unstable" },
      { stage: "rolling_ic", reason: "rank_ic_extremely_low_and_orientation_unstable" },
      { stage: "purged_cv", reason: "rank_ic_extremely_low_and_orientation_unstable" },
      { stage: "feature_correlation", reason: "rank_ic_extremely_low_and_orientation_unstable" }
    );
    debugAlphaResearch({
      hypothesisId: "H3_staged_bundle",
      location: "alpha_research_runner.js:runAlphaResearchBundleStaged",
      message: "staged bundle early stop before cheap stages",
      data: { early_stop_reason: "rank_ic_extremely_low_and_orientation_unstable", skipped_stages: skipped }
    });
    return {
      bundle: {
        factor_diagnostics: diag,
        factor_lineage: lineage,
        early_stop_in_bundle: true,
        decay: null,
        rolling_ic: null,
        purged_cv: null,
        robustness: null,
        overfit: null
      },
      completed_stages: completed,
      skipped_stages: skipped,
      early_stop: true,
      early_stop_reason: "rank_ic_extremely_low_and_orientation_unstable",
      warrant_expensive: { rolling_ic: false, purged_cv: false, feature_correlation: false }
    };
  }

  const decay = alpha_decay.decayProfile(bars, factorValues, options.decay_horizons, shared);
  completed.push("decay");

  const robustnessResult = robustnessMod.icSubsampleStability(bars, factorValues, {
    forward_horizon: horizon,
    config: arCfg,
    winsorize: shared.winsorize
  });
  completed.push("robustness");

  const overfit = overfit_checks.trainTestIcGap(bars, factorValues, {
    forward_horizon: horizon,
    train_pct: options.train_pct,
    config: arCfg,
    winsorize: shared.winsorize
  });
  completed.push("overfit");

  const preliminaryGate = evaluateFactorAcceptance({
    factor_diagnostics: diag,
    robustness: robustnessResult,
    overfit,
    decay
  });
  computeResearchQualityScore(
    { factor_diagnostics: diag, decay, robustness: robustnessResult, overfit },
    preliminaryGate,
    options.data_quality || null
  );

  const weakHealth = diag.factor_health === "weak";
  const robustFailed =
    robustnessResult?.usable && !isStableVerdict(robustnessResult?.verdict);

  const extremelyLowRankIc =
    earlyCfg.enabled &&
    diag.usable &&
    Math.abs(Number(diag.rank_ic || 0)) < earlyCfg.extremely_low_rank_ic;

  const warrantRollingIc = !(extremelyLowRankIc && preliminaryGate.hard_reject);
  let rolling_ic = null;
  if (warrantRollingIc) {
    rolling_ic = rollingIcProfile(bars, factorValues, {
      forward_horizon: horizon,
      config: arCfg,
      winsorize: shared.winsorize
    });
    completed.push("rolling_ic");
  } else {
    skipped.push({
      stage: "rolling_ic",
      reason: extremelyLowRankIc
        ? "preliminary_gate_hard_reject_low_rank_ic"
        : "preliminary_gate_not_warranted"
    });
  }

  let warrantPurgedCv = warrantRollingIc;
  if (earlyCfg.enabled && weakHealth && robustFailed && earlyCfg.skip_purged_cv_on_weak_robustness) {
    warrantPurgedCv = false;
  }

  let purged_cv = null;
  if (warrantPurgedCv) {
    purged_cv = overfit_checks.purgedCvIcSummary(bars, factorValues, {
      forward_horizon: horizon,
      config: arCfg,
      winsorize: shared.winsorize
    });
    completed.push("purged_cv");
  } else if (earlyCfg.enabled && weakHealth && robustFailed && earlyCfg.skip_purged_cv_on_weak_robustness) {
    skipped.push({ stage: "purged_cv", reason: "factor_health_weak_and_robustness_unstable" });
  } else if (!warrantRollingIc) {
    skipped.push({
      stage: "purged_cv",
      reason: skipped.find((s) => s.stage === "rolling_ic")?.reason || "preliminary_gate_not_warranted"
    });
  }

  const warrantFeatureCorrelation = !(
    earlyCfg.enabled &&
    weakHealth &&
    robustFailed &&
    earlyCfg.skip_feature_correlation_on_weak_robustness
  );

  const bundle = {
    factor_diagnostics: diag,
    factor_lineage: lineage,
    decay,
    robustness: robustnessResult,
    overfit,
    rolling_ic,
    purged_cv
  };

  debugAlphaResearch({
    hypothesisId: "H3_staged_bundle",
    location: "alpha_research_runner.js:runAlphaResearchBundleStaged",
    message: "staged bundle expensive stage decisions",
    data: {
      warrant_rolling_ic: warrantRollingIc,
      warrant_purged_cv: warrantPurgedCv,
      warrant_feature_correlation: warrantFeatureCorrelation,
      completed_stages: completed,
      skipped_stages: skipped,
      preliminary_hard_reject: preliminaryGate.hard_reject,
      preliminary_soft_reject: preliminaryGate.soft_reject
    }
  });

  return {
    bundle,
    completed_stages: completed,
    skipped_stages: skipped,
    early_stop: skipped.length > 0,
    early_stop_reason: skipped.length ? skipped[0].reason : null,
    warrant_expensive: {
      rolling_ic: warrantRollingIc,
      purged_cv: warrantPurgedCv,
      feature_correlation: warrantFeatureCorrelation
    }
  };
}

async function runAlphaResearchReport(symbol, options = {}) {
  const arCfg = { ...(config.alpha_research || {}), ...(options.config || {}) };
  const earlyCfg = resolveEarlyStopConfig({ early_stop: options.early_stop, ...options });
  const completedStages = ["data_load"];
  const skippedStages = [];
  const dr =
    options.dateRange && options.dateRange.startDate && options.dateRange.endDate
      ? options.dateRange
      : resolveAlphaResearchWindow(options.startDate, options.endDate);
  const factorStyle = String(options.factorStyle || "scanner").toLowerCase();
  const useCase = String(arCfg.data_source_use_case || "alpha_research").trim() || "alpha_research";

  const baseMeta = {
    symbol,
    factor_style: factorStyle,
    date_range: {
      start_date: dr.startDate,
      end_date: dr.endDate,
      calendar_today: dr.calendar_today,
      end_date_requested: dr.end_date_requested,
      auto_extended_end_to_latest: dr.auto_extended_end_to_latest
    }
  };

  const frozenSession = options.barsSession || options.bars_session || null;
  const resolved = frozenSession
    ? {
        bars: frozenSession.bars || [],
        source: frozenSession.source || "unknown",
        quality: frozenSession.quality || null,
        errors: frozenSession.errors || [],
        is_mock: frozenSession.is_mock === true || frozenSession.quality?.is_mock === true,
        degraded: frozenSession.degraded === true || frozenSession.quality?.degraded === true,
        price_semantics: frozenSession.price_semantics || null
      }
    : resolveSymbolBarsForRange(symbol, dr.startDate, dr.endDate, { useCase, priceSemantics: options.priceSemantics || options.price_semantics });
  baseMeta.price_semantics = resolved.price_semantics || null;
  const bars = resolved.bars || [];

  if (!bars.length) {
    return buildPartialReport(baseMeta, {
      ok: false,
      data_source: resolved.source,
      data_quality: resolved.quality,
      errors: resolved.errors,
      is_mock: resolved.is_mock,
      degraded: resolved.degraded,
      error: "no_bars_loaded",
      early_stop: true,
      early_stop_reason: "no_bars_loaded",
      completed_stages: completedStages,
      skipped_stages: [{ stage: "orientation", reason: "no_bars_loaded" }]
    });
  }

  completedStages.push("data_quality_gate");
  const liq = liquidityMetrics(bars);
  const minBars = earlyCfg.min_bars;
  const qualityScore = Number(resolved.quality?.score);

  if (earlyCfg.enabled) {
    if (resolved.is_mock) {
      return buildPartialReport(baseMeta, {
        ok: false,
        data_source: resolved.source,
        data_quality: resolved.quality,
        is_mock: true,
        degraded: resolved.degraded === true,
        liquidity_metrics: liq,
        early_stop: true,
        early_stop_reason: "mock_data_in_use",
        completed_stages: completedStages,
        skipped_stages: [{ stage: "alpha_research_bundle", reason: "mock_data_in_use" }],
        factor_diagnostics: { usable: false, reason: "mock_data_in_use" }
      });
    }
    if (bars.length < minBars) {
      return buildPartialReport(baseMeta, {
        ok: false,
        data_source: resolved.source,
        data_quality: resolved.quality,
        liquidity_metrics: liq,
        early_stop: true,
        early_stop_reason: `insufficient_bars:${bars.length}<${minBars}`,
        completed_stages: completedStages,
        skipped_stages: [{ stage: "orientation", reason: "insufficient_bars" }],
        bar_count: bars.length
      });
    }
    if (Number.isFinite(qualityScore) && qualityScore < earlyCfg.min_data_quality_score) {
      return buildPartialReport(baseMeta, {
        ok: false,
        data_source: resolved.source,
        data_quality: resolved.quality,
        liquidity_metrics: liq,
        early_stop: true,
        early_stop_reason: `data_quality_below_min:${qualityScore}<${earlyCfg.min_data_quality_score}`,
        completed_stages: completedStages,
        skipped_stages: [{ stage: "alpha_research_bundle", reason: "bad_data_quality" }]
      });
    }
    if (liq.liquidity_usable_ratio < earlyCfg.min_liquidity_usable_ratio) {
      return buildPartialReport(baseMeta, {
        ok: false,
        data_source: resolved.source,
        data_quality: resolved.quality,
        liquidity_metrics: liq,
        early_stop: true,
        early_stop_reason: `low_liquidity_usable_ratio:${liq.liquidity_usable_ratio}`,
        completed_stages: completedStages,
        skipped_stages: [{ stage: "alpha_research_bundle", reason: "unusable_liquidity" }]
      });
    }
  }

  const fh = Number(arCfg.forward_horizon || 5);
  const rawTech = factor_lab.buildScannerStyleTechnicalFactorInput(bars);
  const orientation = resolveFactorOrientation(bars, rawTech, {
    forward_horizon: fh,
    config: arCfg
  });
  completedStages.push("orientation");

  if (
    earlyCfg.enabled &&
    orientation.rank_ic != null &&
    Math.abs(orientation.rank_ic) < earlyCfg.extremely_low_rank_ic &&
    orientation.orientation_unstable === true
  ) {
    const diag = require("../factor_diagnostics").diagnoseBarsFactor(bars, orientation.oriented_values, {
      forward_horizon_days: fh
    });
    completedStages.push("factor_diagnostics_lite");
    skippedStages.push(
      { stage: "purged_cv", reason: "rank_ic_extremely_low_and_orientation_unstable" },
      { stage: "feature_correlation", reason: "rank_ic_extremely_low_and_orientation_unstable" }
    );
    return buildPartialReport(baseMeta, {
      ok: false,
      data_source: resolved.source,
      data_quality: resolved.quality,
      liquidity_metrics: liq,
      factor_orientation: orientation,
      factor_diagnostics: diag,
      alpha_research_bundle: {
        factor_diagnostics: diag,
        rolling_ic: null,
        purged_cv: null,
        robustness: null
      },
      early_stop: true,
      early_stop_reason: "rank_ic_extremely_low_and_orientation_unstable",
      completed_stages: completedStages,
      skipped_stages: skippedStages
    });
  }

  const factorBuild = await buildAlphaResearchFactorInput(symbol, bars, {
    factorStyle,
    forward_horizon: fh,
    configRoot: { alpha_research: arCfg },
    orientedTech: orientation.oriented_values,
    ic_context: orientation.ic_context
  });
  factorBuild.factor_orientation = orientation;
  const factorValues = orientation.oriented_values;
  completedStages.push("factor_build");

  const staged = runAlphaResearchBundleStaged(bars, factorValues, {
    forward_horizon: fh,
    config: arCfg,
    factor_style: factorStyle,
    factor_lineage: factorBuild.factor_lineage,
    orientation,
    early_stop: earlyCfg
  });
  completedStages.push(...staged.completed_stages.filter((s) => !completedStages.includes(s)));
  skippedStages.push(...staged.skipped_stages);

  let feature_corr = null;
  const skipFeatureCorr =
    staged.warrant_expensive?.feature_correlation === false ||
    skippedStages.some((s) => s.stage === "feature_correlation");

  if (skipFeatureCorr) {
    if (!skippedStages.some((s) => s.stage === "feature_correlation")) {
      skippedStages.push({
        stage: "feature_correlation",
        reason:
          staged.skipped_stages.find((s) => s.stage === "purged_cv")?.reason ||
          "factor_health_weak_and_robustness_unstable"
      });
    }
  } else {
    feature_corr = buildFeatureCorrelationInputs(bars, factorBuild, factorValues, arCfg);
    completedStages.push("feature_correlation");
  }

  const fundamentals = await fetchFundamentalsSnapshot(symbol, { configRoot: { alpha_research: arCfg } });
  completedStages.push("fundamentals_snapshot");

  const dataWarnings = [];
  if (resolved.volume_enrichment?.enriched) {
    if (resolved.volume_enrichment.source === "amount_turnover_inferred") {
      dataWarnings.push(`share_volume_inferred:${resolved.volume_enrichment.merged_rows || 0}_rows`);
    } else {
      dataWarnings.push(`share_volume_merged:${resolved.volume_enrichment.merged_rows || 0}_rows`);
    }
  } else if (liq.share_volume_usable_ratio < 0.5 && liq.liquidity_usable_ratio >= 0.99) {
    dataWarnings.push("tencent_amount_liquidity_proxy_active");
  } else if (liq.liquidity_usable_ratio < 0.5) {
    dataWarnings.push("low_liquidity_usable_ratio");
  }
  if (resolved.is_mock) dataWarnings.push("mock_data_in_use");
  if (resolved.mock_fallback_blocked) dataWarnings.push("mock_fallback_blocked");
  if (factorBuild.sentiment_summary && (factorBuild.sentiment_summary.headline_count || 0) === 0) {
    dataWarnings.push("no_sentiment_headlines_for_multimodal");
  }
  if (orientation.inverted || orientation.selected !== "momentum") {
    dataWarnings.push(`factor_orientation:${orientation.selected}`);
  }
  if (orientation.orientation_unstable === true) {
    dataWarnings.push("orientation_unstable");
  }

  const gate = evaluateFactorAcceptance({
    factor_diagnostics: staged.bundle?.factor_diagnostics,
    rolling_ic: staged.bundle?.rolling_ic,
    robustness: staged.bundle?.robustness,
    overfit: staged.bundle?.overfit,
    decay: staged.bundle?.decay,
    purged_cv: staged.bundle?.purged_cv,
    feature_correlation: feature_corr
  });
  const { buildFactorTearsheet } = require("./factor_tearsheet");
  const factor_tearsheet = buildFactorTearsheet({
    bars,
    factorValues,
    bundle: staged.bundle,
    acceptance: gate,
    factorStyle,
    forwardHorizon: fh,
    costBps: Number(arCfg.factor_tearsheet_cost_bps ?? 10)
  });
  completedStages.push("factor_tearsheet");

  debugAlphaResearch({
    hypothesisId: "H2_gate_inputs",
    location: "alpha_research_runner.js:evaluateFactorAcceptance",
    message: "gate inputs include decay and feature_correlation",
    data: {
      has_decay: staged.bundle?.decay != null,
      has_feature_correlation: feature_corr != null,
      gate_hard_reject: gate.hard_reject,
      gate_soft_reject: gate.soft_reject
    }
  });
  debugAlphaResearch({
    hypothesisId: "H5_included_in_factor",
    location: "alpha_research_runner.js:runAlphaResearchReport",
    message: "included_in_factor flags",
    data: {
      sentiment_included: factorBuild.sentiment_summary?.included_in_factor === true,
      fundamentals_included: fundamentals?.included_in_factor === true,
      factor_mode: factorBuild.factor_mode
    }
  });

  return {
    ok: true,
    ...baseMeta,
    data_source: resolved.source,
    data_quality: resolved.quality,
    data_warnings: dataWarnings,
    volume_enrichment: resolved.volume_enrichment || null,
    liquidity_metrics: liq,
    volume_usable_ratio: liq.liquidity_usable_ratio,
    share_volume_usable_ratio: liq.share_volume_usable_ratio,
    is_mock: resolved.is_mock === true,
    degraded: resolved.degraded === true,
    mock_fallback_blocked: resolved.mock_fallback_blocked === true,
    amount_vs_volume_warning: resolved.amount_vs_volume_warning || null,
    fallback_attempts: resolved.fallback_attempts || null,
    factor_style: factorStyle,
    factor_mode: factorBuild.factor_mode,
    factor_orientation: {
      mode: orientation.mode,
      selected: orientation.selected,
      inverted: orientation.inverted === true,
      multiplier: orientation.multiplier,
      rank_ic_raw: orientation.rank_ic_raw,
      rank_ic: orientation.rank_ic,
      factor_health: orientation.factor_health,
      orientation_unstable: orientation.orientation_unstable === true,
      oos_rank_ic: orientation.oos_rank_ic ?? null,
      oriented_signal: orientation.oriented_signal ?? null
    },
    regime_summary: factorBuild.regime_summary || null,
    sentiment_summary: factorBuild.sentiment_summary,
    multimodal_snapshot: factorBuild.multimodal_snapshot,
    fundamentals_snapshot: fundamentals.skipped ? fundamentals : fundamentals,
    alpha_research_bundle: staged.bundle,
    feature_correlation: feature_corr,
    factor_acceptance: gate,
    factor_tearsheet,
    partial_result: staged.early_stop === true || skippedStages.length > 0,
    early_stop: staged.early_stop === true,
    early_stop_reason: staged.early_stop_reason,
    completed_stages: completedStages,
    skipped_stages: skippedStages,
    ml_alpha_invoked: false
  };
}

module.exports = {
  runAlphaResearchReport,
  runAlphaResearchBundleStaged,
  resolveEarlyStopConfig,
  liquidityUsableRatio,
  shareVolumeUsableRatio
};
