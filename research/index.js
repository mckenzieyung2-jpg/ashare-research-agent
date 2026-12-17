/**
 * Alpha Research Layer — factor lab, regimes, decay, robustness, overfit, feature correlation.
 */
const factor_lab = require("./factor_lab");
const regime_detection = require("./regime_detection");
const alpha_decay = require("./alpha_decay");
const robustness = require("./robustness");
const overfit_checks = require("./overfit_checks");
const feature_correlation = require("./feature_correlation");
const utils = require("./utils");
const { rollingIcProfile } = require("./rolling_ic");
const { factorTurnoverProxy } = require("./turnover_proxy");
const { walkforwardNarrative } = require("./walkforward_narrative");
const { resolveAlphaResearchConfig } = require("./config_resolve");
const cross_section = require("./cross_section");
const factor_acceptance_gate = require("./factor_acceptance_gate");
const research_quality_score = require("./research_quality_score");
const regime_gate = require("./regime_gate");
const factor_lineage = require("./factor_lineage");

function resolveFactorSeries(bars, factorStyle) {
  return factor_lineage.resolveFactorWithLineage(bars, factorStyle).values;
}

function resolveFactorSeriesWithLineage(bars, factorStyle, options = {}) {
  return factor_lineage.resolveFactorWithLineage(bars, factorStyle, options);
}

/**
 * Run a compact research bundle on bars + one factor series (for agent / scripts).
 */
function runAlphaResearchBundle(bars, factorValues, options = {}) {
  const cfg = resolveAlphaResearchConfig(options.config || {});
  const horizon = Number(options.forward_horizon || 5);
  const factorStyle = options.factor_style || "scanner";
  const lineage =
    options.factor_lineage ||
    factor_lineage.lineageForStyle(factorStyle, { forward_horizon: horizon });
  const diag = require("../factor_diagnostics").diagnoseBarsFactor(bars, factorValues, {
    forward_horizon_days: horizon,
    ...options.factor_diag
  });
  const shared = { config: cfg, winsorize: cfg.winsorize_enabled && options.winsorize !== false };
  const regime_stratified = require("./regime_stratified_validation").regimeStratifiedValidation(
    bars,
    factorValues,
    { forward_horizon: horizon, config: cfg, winsorize: shared.winsorize }
  );
  return {
    factor_diagnostics: diag,
    factor_lineage: lineage,
    regime: regime_detection.summarizeRegimes(bars),
    regime_stratified,
    decay: alpha_decay.decayProfile(bars, factorValues, options.decay_horizons, shared),
    robustness: robustness.icSubsampleStability(bars, factorValues, {
      forward_horizon: horizon,
      config: cfg,
      winsorize: shared.winsorize
    }),
    overfit: overfit_checks.trainTestIcGap(bars, factorValues, {
      forward_horizon: horizon,
      train_pct: options.train_pct,
      config: cfg,
      winsorize: shared.winsorize
    }),
    purged_cv: options.include_purged_cv === false
      ? null
      : overfit_checks.purgedCvIcSummary(bars, factorValues, {
          forward_horizon: horizon,
          config: cfg,
          winsorize: shared.winsorize
        }),
    rolling_ic: options.include_rolling_ic === false
      ? null
      : rollingIcProfile(bars, factorValues, { forward_horizon: horizon, config: cfg, winsorize: shared.winsorize }),
    turnover: factorTurnoverProxy(factorValues),
    walkforward: walkforwardNarrative()
  };
}

function runAlphaResearchLite(bars, factorValues, options = {}) {
  const cfg = resolveAlphaResearchConfig(options.config || {});
  const horizon = Number(options.forward_horizon || 5);
  const shared = { config: cfg, winsorize: cfg.winsorize_enabled && options.winsorize !== false };
  return {
    regime: regime_detection.summarizeRegimes(bars),
    robustness: robustness.icSubsampleStability(bars, factorValues, {
      forward_horizon: horizon,
      config: cfg,
      winsorize: shared.winsorize
    }),
    overfit: overfit_checks.trainTestIcGap(bars, factorValues, {
      forward_horizon: horizon,
      config: cfg,
      winsorize: shared.winsorize
    }),
    rolling_ic: rollingIcProfile(bars, factorValues, { forward_horizon: horizon, config: cfg, winsorize: shared.winsorize })
  };
}

module.exports = {
  factor_lab,
  regime_detection,
  regime_gate,
  alpha_decay,
  robustness,
  overfit_checks,
  feature_correlation,
  factor_acceptance_gate,
  research_quality_score,
  factor_lineage,
  utils,
  bars_session: require("./bars_session"),
  regime_stratified_validation: require("./regime_stratified_validation"),
  research_validation_report: require("./research_validation_report"),
  rollingIcProfile,
  factorTurnoverProxy,
  walkforwardNarrative,
  resolveAlphaResearchConfig,
  resolveFactorSeries,
  resolveFactorSeriesWithLineage,
  runAlphaResearchBundle,
  runAlphaResearchLite,
  runAlphaResearchReport: require("./alpha_research_runner").runAlphaResearchReport,
  cross_section,
  ml_feature_builder: require("./ml_feature_builder"),
  ml_alpha_engine: require("./ml_alpha_engine"),
  buildMlFeatureMatrix: require("./ml_feature_builder").buildMlFeatureMatrix,
  buildCrossSectionalDataset: require("./cross_sectional_dataset").buildCrossSectionalDataset,
  crossSectionalValidation: require("./cross_sectional_validation"),
  researchUniverse: require("./research_universe"),
  pitSecurityMeta: require("./pit_security_meta"),
  runMlAlphaEngine: require("./ml_alpha_engine").runMlAlphaEngine,
  runMlAlphaPortfolio: require("./ml_alpha_portfolio").runMlAlphaPortfolio,
  ml_alpha_portfolio: require("./ml_alpha_portfolio")
};
