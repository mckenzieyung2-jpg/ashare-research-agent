/**
 * Alpha-research factor construction: multimodal scanner + optional fundamentals snapshot.
 */
const config = require("../config.json");
const { getSentiment } = require("../sentiment_engine");
const { buildScannerStyleFactorInput, buildScannerStyleTechnicalFactorInput } = require("./factor_lab");
const { lastBarMultimodalSnapshot } = require("./multimodal_alpha");
const { resolveCompositeRegimeFromBars } = require("./regime_gate");
const factor_lineage = require("./factor_lineage");
const {
  fetchFundamentalsWithFallback,
  compactFundamentalsSnapshot
} = require("../fundamentals_provider");

function alphaMultimodalConfig(configRoot = config) {
  const ar = configRoot.alpha_research || {};
  if (ar.multimodal_alpha && typeof ar.multimodal_alpha === "object") {
    return ar.multimodal_alpha;
  }
  const sm = ar.scanner || {};
  return sm.multimodal_alpha && typeof sm.multimodal_alpha === "object" ? sm.multimodal_alpha : null;
}

function mapHeadlinesForMultimodal(headlines) {
  return (headlines || []).map((h) => ({
    title: h.title,
    score: h.score,
    published_at: h.published_at || h.date || h.time
  }));
}

async function buildAlphaResearchFactorInput(symbol, bars, options = {}) {
  const factorStyle = String(options.factorStyle || "scanner").toLowerCase();
  const mmCfg = alphaMultimodalConfig(options.configRoot);
  const useMultimodal =
    options.multimodal !== false &&
    (factorStyle === "scanner" || factorStyle === "scan") &&
    mmCfg &&
    mmCfg.enabled === true;

  if (!useMultimodal) {
    const { values, lineage } = factor_lineage.resolveFactorWithLineage(bars, factorStyle, options);
    return {
      factorValues: values,
      factor_lineage: lineage,
      multimodal_snapshot: null,
      sentiment_summary: { included_in_factor: false },
      factor_mode: "technical_only"
    };
  }

  let sentiment = null;
  let headlines = [];
  try {
    const lb = Number(mmCfg.text_lookback_days || 5);
    sentiment = await getSentiment(symbol, {
      lookback_days: lb,
      from_scan: mmCfg.from_scan === true,
      force_deepseek: mmCfg.force_deepseek === true,
      skip_deepseek: mmCfg.skip_deepseek === true
    });
    headlines = mapHeadlinesForMultimodal(sentiment.headlines || []);
  } catch (e) {
    sentiment = { error: e.message || String(e), headlines: [] };
    headlines = [];
  }

  const regimeSummary = resolveCompositeRegimeFromBars(bars);
  const multimodal = {
    enabled: true,
    headlines,
    weights: mmCfg.weights,
    regime_summary: regimeSummary,
    ic_context: options.ic_context || null,
    configRoot: options.configRoot?.alpha_research || null,
    text_sentiment_scale: mmCfg.text_sentiment_scale,
    headline_decay_per_bar: mmCfg.headline_decay_per_bar,
    normalization: mmCfg.normalization,
    rolling_zscore_lookback: mmCfg.rolling_zscore_lookback,
    rolling_zscore_clip: mmCfg.rolling_zscore_clip
  };
  const tech = options.orientedTech || buildScannerStyleTechnicalFactorInput(bars);
  const factorMode = String(mmCfg.factor_values_mode || "technical_primary").toLowerCase();
  const sentimentIncludedInFactor = factorMode === "fused";
  const factorValues =
    factorMode === "fused" ? buildScannerStyleFactorInput(bars, { multimodal }) : tech;
  const snapshotOpts = {
    regime_summary: regimeSummary,
    ic_context: options.ic_context || null,
    configRoot: options.configRoot?.alpha_research || null
  };
  const multimodal_snapshot = lastBarMultimodalSnapshot(bars, multimodal, tech, snapshotOpts);
  const lineage = factor_lineage.lineageForStyle("scanner", {
    forward_horizon: options.forward_horizon,
    multimodal_enabled: true,
    factor_values_mode: factorMode
  });

  return {
    factorValues,
    factor_lineage: lineage,
    multimodal_snapshot,
    regime_summary: regimeSummary,
    sentiment_summary: sentiment
      ? {
          sentiment_score: sentiment.sentiment_score,
          sentiment_label: sentiment.sentiment_label,
          headline_count: sentiment.headline_count ?? headlines.length,
          source: sentiment.source,
          news_source: sentiment.news_source,
          score_breakdown: sentiment.score_breakdown || null,
          cache_refresh_hint: sentiment.cache_refresh_hint || null,
          included_in_factor: sentimentIncludedInFactor
        }
      : { included_in_factor: false },
    factor_mode: factorMode === "fused" ? "scanner_multimodal_fused" : "scanner_multimodal_technical_primary"
  };
}

async function fetchFundamentalsSnapshot(symbol, options = {}) {
  const ar = (options.configRoot || config).alpha_research || {};
  const fCfg = ar.fundamentals || {};
  if (fCfg.enabled === false) {
    return { skipped: true, reason: "fundamentals_disabled", optional: true, included_in_factor: false };
  }
  const raw = await fetchFundamentalsWithFallback(symbol, { optional: fCfg.optional !== false });
  return { ...compactFundamentalsSnapshot({ ...raw, optional: fCfg.optional !== false }), included_in_factor: false };
}

module.exports = {
  alphaMultimodalConfig,
  buildAlphaResearchFactorInput,
  fetchFundamentalsSnapshot
};
