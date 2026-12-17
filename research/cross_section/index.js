/**
 * Cross-sectional RankIC: one row per symbol (same "as of" bar), factor vs forward return.
 */
const { corr, rank, round } = require("../utils");

/**
 * @param {Array<{ factor: number, forward_ret: number }>} rows
 */
function crossSectionRankIc(rows) {
  const valid = rows.filter((r) => Number.isFinite(r.factor) && Number.isFinite(r.forward_ret));
  if (valid.length < 8) {
    return { usable: false, reason: "insufficient_cross_section_names", n: valid.length };
  }
  const f = valid.map((r) => r.factor);
  const y = valid.map((r) => r.forward_ret);
  const ric = corr(rank(f), rank(y));
  return {
    usable: true,
    n: valid.length,
    rank_ic: round(ric, 6),
    note: "Single-date snapshot RankIC across symbols; not comparable to single-name time-series IC without panel alignment."
  };
}

async function buildCrossScanPanelFromResults(results, options = {}) {
  const { resolveSymbolData } = require("../../data_provider");
  const { buildFactorInputForScanner } = require("../scanner_factor_bridge");
  const scanDays = Number(options.scan_days || 120);
  const horizon = Number(options.horizon || 5);
  const maxSyms = Math.min(80, Math.max(8, Number(options.max_symbols || 40)));
  const panel = [];
  for (const row of results) {
    if (!row || row.skipped) continue;
    if (panel.length >= maxSyms) break;
    const resolved = resolveSymbolData(row.symbol, scanDays, { useCase: "scan" });
    const bars = (resolved.bars || []).filter((b) => Number.isFinite(b.close) && Number.isFinite(b.volume));
    if (bars.length < horizon + 25) continue;
    const { factorInput: fi } = await buildFactorInputForScanner(row, bars);
    const L = bars.length - 1 - horizon;
    if (L < 20) continue;
    const f = fi[L];
    const c0 = bars[L].close;
    const c1 = bars[L + horizon].close;
    if (!Number.isFinite(f) || !Number.isFinite(c0) || !Number.isFinite(c1) || c0 <= 0) continue;
    panel.push({ symbol: row.symbol, factor: f, forward_ret: (c1 - c0) / c0 });
  }
  const ric = crossSectionRankIc(panel);
  return {
    ...ric,
    symbols_used: panel.length,
    horizon
  };
}

module.exports = {
  crossSectionRankIc,
  buildCrossScanPanelFromResults
};
