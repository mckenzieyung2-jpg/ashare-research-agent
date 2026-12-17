/**
 * Factor lineage metadata for governance, explainability, and debugging.
 */
const config = require("../config.json");

const FACTOR_REGISTRY = {
  scanner: {
    source_module: "factor_lab",
    factor_family: "scanner_technical",
    normalization_mode: "none",
    dependencies: ["ema20", "ema60", "volume_ratio", "return_5d"]
  },
  scanner_multimodal: {
    source_module: "multimodal_alpha",
    factor_family: "scanner_multimodal",
    normalization_mode: "rolling_zscore",
    dependencies: ["scanner_technical", "microstructure", "event", "text"]
  },
  mtf: {
    source_module: "factor_lab",
    factor_family: "mtf_signal",
    normalization_mode: "none",
    dependencies: ["ema5", "ema20", "momentum_5d"]
  },
  momentum20: {
    source_module: "factor_lab",
    factor_family: "momentum20",
    normalization_mode: "none",
    dependencies: ["ema20", "close"]
  },
  momentum_vol: {
    source_module: "factor_lab",
    factor_family: "momentum_over_vol",
    normalization_mode: "none",
    dependencies: ["momentum_5d", "realized_vol_20d"]
  },
  reversal5d: {
    source_module: "factor_lab",
    factor_family: "reversal5d",
    normalization_mode: "none",
    dependencies: ["return_5d"]
  }
};

function resolveMultimodalNormalizationMode() {
  const mm = (config.alpha_research && config.alpha_research.scanner) || {};
  const mode = mm.multimodal_alpha && mm.multimodal_alpha.normalization;
  return mode || "rolling_zscore";
}

function buildFactorLineage({
  source_module,
  normalization_mode,
  horizon,
  factor_family,
  dependencies = []
}) {
  return {
    source_module,
    normalization_mode: normalization_mode || "none",
    horizon: horizon ?? null,
    created_at: new Date().toISOString(),
    factor_family,
    dependencies
  };
}

function lineageForStyle(factorStyle, options = {}) {
  const style = String(factorStyle || "scanner").toLowerCase();
  const horizon = options.forward_horizon ?? options.horizon ?? null;
  const base = FACTOR_REGISTRY[style] || FACTOR_REGISTRY.scanner;
  let normalization_mode = base.normalization_mode;
  if (style === "scanner" && options.multimodal_enabled) {
    const mm = FACTOR_REGISTRY.scanner_multimodal;
    return buildFactorLineage({
      source_module: mm.source_module,
      normalization_mode: resolveMultimodalNormalizationMode(),
      horizon,
      factor_family: mm.factor_family,
      dependencies: mm.dependencies
    });
  }
  return buildFactorLineage({
    source_module: base.source_module,
    normalization_mode,
    horizon,
    factor_family: base.factor_family,
    dependencies: base.dependencies
  });
}

function resolveFactorWithLineage(bars, factorStyle, options = {}) {
  const factor_lab = require("./factor_lab");
  const style = String(factorStyle || "scanner").toLowerCase();
  let values;
  if (style === "mtf" || style === "mtf_signal") values = factor_lab.buildMtfStyleFactorInput(bars);
  else if (style === "scanner" || style === "scan") values = factor_lab.buildScannerStyleFactorInput(bars, options);
  else if (style === "momentum20") values = factor_lab.momentumFactor20(bars);
  else if (style === "momentum_vol") values = factor_lab.momentumOverVolFactor(bars);
  else if (style === "reversal5d") values = factor_lab.reversalFactor5d(bars);
  else values = factor_lab.buildScannerStyleFactorInput(bars, options);
  const lineage = lineageForStyle(style, {
    forward_horizon: options.forward_horizon,
    multimodal_enabled: Boolean(options.multimodal && options.multimodal.enabled)
  });
  return { values, lineage };
}

module.exports = {
  FACTOR_REGISTRY,
  buildFactorLineage,
  lineageForStyle,
  resolveFactorWithLineage
};
