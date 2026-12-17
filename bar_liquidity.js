/**
 * Share volume vs turnover (amount) liquidity semantics for A-share providers.
 */
function barLiquidity(bar) {
  if (!bar) return 0;
  if (bar.volume_usable === true && Number(bar.volume) > 0) return Number(bar.volume);
  if (Number.isFinite(bar.amount) && bar.amount > 0) return Number(bar.amount);
  return Number(bar.volume || 0);
}

function isLiquidityUsable(bar) {
  if (!bar) return false;
  if (bar.liquidity_usable === true) return true;
  if (bar.volume_usable === true && Number(bar.volume) > 0) return true;
  return Number.isFinite(bar.amount) && Number(bar.amount) > 0;
}

function shareVolumeUsableRatio(bars) {
  if (!Array.isArray(bars) || !bars.length) return 0;
  const n = bars.filter((b) => b.volume_usable === true).length;
  return Number((n / bars.length).toFixed(4));
}

function liquidityUsableRatio(bars) {
  if (!Array.isArray(bars) || !bars.length) return 0;
  const n = bars.filter(isLiquidityUsable).length;
  return Number((n / bars.length).toFixed(4));
}

function inferShareVolumeFromAmount(bar, options = {}) {
  if (!bar || (bar.volume_usable === true && Number(bar.volume) > 0)) return bar;
  if (options.enabled === false) return bar;
  const amt = Number(bar.amount);
  const cl = Number(bar.close);
  if (!(amt > 0) || !(cl > 0)) return bar;
  // amount is CNY turnover and close is CNY/share, so this estimates shares, not lots.
  const inferred = Math.round(amt / cl);
  if (inferred <= 0) return bar;
  return {
    ...bar,
    volume: inferred,
    volume_usable: options.markUsable === true,
    liquidity_usable: true,
    volume_source: "amount_turnover_inferred",
    volume_confidence: "inferred",
    volume_inference_confidence: "low",
    liquidity_source: "amount_turnover_inferred"
  };
}

function inferShareVolumeFromAmountBars(bars, options = {}) {
  if (!Array.isArray(bars) || !bars.length) return { bars, inferred_rows: 0 };
  let inferred = 0;
  const out = bars.map((b) => {
    const next = inferShareVolumeFromAmount(b, options);
    if (next.volume_source === "amount_turnover_inferred" && b.volume_source !== "amount_turnover_inferred") {
      inferred += 1;
    }
    return next;
  });
  return { bars: out, inferred_rows: inferred };
}

function liquidityMetrics(bars) {
  const total = Array.isArray(bars) ? bars.length : 0;
  let shareVolZero = 0;
  let liquidityMissing = 0;
  for (const bar of bars || []) {
    const vol = Number(bar?.volume || 0);
    if (bar?.volume_usable !== true || !Number.isFinite(vol) || vol <= 0) shareVolZero += 1;
    if (!isLiquidityUsable(bar)) liquidityMissing += 1;
  }
  return {
    row_count: total,
    share_volume_usable_ratio: shareVolumeUsableRatio(bars),
    liquidity_usable_ratio: liquidityUsableRatio(bars),
    share_volume_zero_rows: shareVolZero,
    liquidity_missing_rows: liquidityMissing
  };
}

module.exports = {
  barLiquidity,
  isLiquidityUsable,
  shareVolumeUsableRatio,
  liquidityUsableRatio,
  inferShareVolumeFromAmount,
  inferShareVolumeFromAmountBars,
  liquidityMetrics
};
