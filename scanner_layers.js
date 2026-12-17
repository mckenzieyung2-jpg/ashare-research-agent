/**
 * Layered scan_top validation tiers: lite_screen → factor_diagnostics → full_validation.
 */
const config = require("./config.json");

const LAYER_LITE = "lite_screen";
const LAYER_FACTOR = "factor_diagnostics";
const LAYER_FULL = "full_validation";

function resolveLayeredScanConfig(options = {}) {
  const sc = config.scanner || {};
  const layered = { ...(sc.layered_scan || {}), ...(options.layeredScan || options.layered_scan || {}) };
  const enabled = layered.enabled !== false;
  const factorTopK = Math.max(
    1,
    Number(
      options.factorDiagnosticsTopK ??
        options.factor_diagnostics_top_k ??
        layered.factor_diagnostics_top_k ??
        25
    )
  );
  const fullTopK = Math.max(
    1,
    Number(options.fullValidationTopK ?? options.full_validation_top_k ?? layered.full_validation_top_k ?? 8)
  );
  return {
    enabled,
    factor_diagnostics_top_k: factorTopK,
    full_validation_top_k: Math.min(fullTopK, factorTopK)
  };
}

function pickSymbolsForLayer(sortedValidRows, layerCfg) {
  const factorK = layerCfg.factor_diagnostics_top_k;
  const fullK = layerCfg.full_validation_top_k;
  const valid = (sortedValidRows || []).filter((r) => r && !r.skipped && r.symbol);

  const factorSyms = new Set(valid.slice(0, factorK).map((r) => r.symbol));

  const earlyRanked = [...valid].sort((a, b) => {
    const ae = Number.isFinite(a.early_signal_score)
      ? a.early_signal_score
      : (a.tape_heat_score || 0) * 0.55 + (a.volume_ratio || 0) * 18;
    const be = Number.isFinite(b.early_signal_score)
      ? b.early_signal_score
      : (b.tape_heat_score || 0) * 0.55 + (b.volume_ratio || 0) * 18;
    return be - ae;
  });
  const earlyPick = Math.max(4, Math.ceil(factorK * 0.35));
  for (const row of earlyRanked.slice(0, earlyPick)) {
    factorSyms.add(row.symbol);
  }

  const fullPool = valid.filter((r) => factorSyms.has(r.symbol));
  const fullSyms = new Set(fullPool.slice(0, fullK).map((r) => r.symbol));
  const earlyFullPick = Math.max(2, Math.ceil(fullK * 0.5));
  for (const row of earlyRanked.filter((r) => factorSyms.has(r.symbol)).slice(0, earlyFullPick)) {
    if (fullSyms.size >= fullK) break;
    fullSyms.add(row.symbol);
  }

  return { factorSyms, fullSyms };
}

function resolveValidationLayer(symbol, factorSyms, fullSyms) {
  if (fullSyms.has(symbol)) return LAYER_FULL;
  if (factorSyms.has(symbol)) return LAYER_FACTOR;
  return LAYER_LITE;
}

module.exports = {
  LAYER_LITE,
  LAYER_FACTOR,
  LAYER_FULL,
  resolveLayeredScanConfig,
  pickSymbolsForLayer,
  resolveValidationLayer
};
