/**
 * Scanner factor input: technical-only or multimodal (shared by market_scanner + cross_section).
 */
const config = require("../config.json");
const { buildScannerStyleFactorInput, buildScannerStyleTechnicalFactorInput } = require("./factor_lab");
const { lastBarMultimodalSnapshot } = require("./multimodal_alpha");
const { getSentiment } = require("../sentiment_engine");
const {
  resolveFactorOrientation,
  applyIcWeightAdjustment
} = require("./factor_orientation");
const { alphaMultimodalConfig } = require("./alpha_research_factors");

function scannerMultimodalConfig(configRoot = config) {
  const sm = (configRoot.alpha_research && configRoot.alpha_research.scanner) || {};
  return sm.multimodal_alpha && typeof sm.multimodal_alpha === "object" ? sm.multimodal_alpha : null;
}

function compactFactorOrientation(orientation) {
  if (!orientation) return null;
  return {
    mode: orientation.mode,
    selected: orientation.selected,
    inverted: orientation.inverted === true,
    multiplier: orientation.multiplier,
    rank_ic_raw: orientation.rank_ic_raw,
    rank_ic: orientation.rank_ic,
    factor_health: orientation.factor_health,
    orientation_unstable: orientation.orientation_unstable === true,
    oos_rank_ic: orientation.oos_rank_ic ?? null
  };
}

/**
 * @returns {Promise<{ factorInput, multimodal_snapshot, factor_orientation, oriented_signal }>}
 */
async function buildFactorInputForScanner(item, bars, options = {}) {
  const configRoot = options.configRoot || config;
  const arCfg = configRoot.alpha_research || {};
  const fh = Number(options.forward_horizon || arCfg.forward_horizon || 5);
  const tech = buildScannerStyleTechnicalFactorInput(bars);
  const orientation = resolveFactorOrientation(bars, tech, {
    forward_horizon: fh,
    config: arCfg
  });

  const mmCfg = scannerMultimodalConfig(configRoot) || alphaMultimodalConfig({ alpha_research: arCfg });
  const fastScan = options.fastScan === true || options.skip_sentiment === true;
  const factorValuesMode = String(
    mmCfg?.factor_values_mode || arCfg.multimodal_alpha?.factor_values_mode || "technical_primary"
  ).toLowerCase();

  if (!mmCfg || mmCfg.enabled !== true || fastScan) {
    return {
      factorInput: orientation.oriented_values,
      multimodal_snapshot: null,
      factor_orientation: compactFactorOrientation(orientation),
      oriented_signal: orientation.oriented_signal
    };
  }

  const headlinesCache = options.headlinesCache;
  let headlines = [];
  if (headlinesCache instanceof Map && headlinesCache.has(item.symbol)) {
    headlines = headlinesCache.get(item.symbol) || [];
  } else {
    try {
      const lb = Number(mmCfg.text_lookback_days || 5);
      const sentiment = await getSentiment(item.symbol, {
        lookback_days: lb,
        from_scan: mmCfg.from_scan !== false
      });
      headlines = sentiment.headlines || [];
    } catch (_) {
      headlines = [];
    }
  }

  let weights = { ...(mmCfg.weights || arCfg.multimodal_alpha?.weights || {}) };
  if (arCfg.ic_weight_adjustment?.enabled !== false && orientation.ic_context) {
    weights = applyIcWeightAdjustment(weights, orientation.ic_context, arCfg);
  }

  const multimodal = {
    enabled: true,
    headlines,
    weights,
    text_sentiment_scale: mmCfg.text_sentiment_scale,
    headline_decay_per_bar: mmCfg.headline_decay_per_bar,
    normalization: mmCfg.normalization,
    rolling_zscore_lookback: mmCfg.rolling_zscore_lookback,
    rolling_zscore_clip: mmCfg.rolling_zscore_clip,
    ic_context: orientation.ic_context,
    configRoot: arCfg
  };

  const factorInput =
    factorValuesMode === "fused"
      ? buildScannerStyleFactorInput(bars, { multimodal })
      : orientation.oriented_values;
  const multimodal_snapshot = lastBarMultimodalSnapshot(bars, multimodal, tech, {
    ic_context: orientation.ic_context,
    configRoot: arCfg
  });

  return {
    factorInput,
    multimodal_snapshot,
    factor_orientation: compactFactorOrientation(orientation),
    oriented_signal: orientation.oriented_signal
  };
}

module.exports = {
  buildFactorInputForScanner,
  scannerMultimodalConfig,
  compactFactorOrientation
};
