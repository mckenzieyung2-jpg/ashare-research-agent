/**
 * IC-aware multimodal weight caps (no factor_lab dependency).
 */
function applyIcWeightAdjustment(baseWeights, icContext = {}, configRoot = {}) {
  const adj = configRoot.ic_weight_adjustment || {};
  if (adj.enabled === false) return baseWeights;
  const rankIc = icContext.rank_ic_raw ?? icContext.rank_ic;
  const absIc = Math.abs(Number(rankIc) || 0);
  const weakThreshold = Number(adj.weak_ic_threshold ?? 0.05);
  const techCap = Number(adj.technical_weight_cap_when_weak ?? 0.18);
  const w = { ...baseWeights };
  if (!Number.isFinite(rankIc) || absIc < weakThreshold) {
    w.technical = Math.min(Number(w.technical || 0), techCap);
  }
  if (Number.isFinite(rankIc) && rankIc < -Number(adj.invert_threshold ?? 0.03)) {
    w.technical = Math.min(Number(w.technical || 0), Math.min(techCap, 0.15));
    w.text_sentiment = Math.max(Number(w.text_sentiment || 0), 0.42);
    w.event = Math.max(Number(w.event || 0), 0.12);
  }
  const sum =
    Number(w.technical || 0) +
    Number(w.microstructure || 0) +
    Number(w.event || 0) +
    Number(w.text_sentiment || 0);
  if (!(sum > 0)) return baseWeights;
  return {
    technical: Number(w.technical || 0) / sum,
    microstructure: Number(w.microstructure || 0) / sum,
    event: Number(w.event || 0) / sum,
    text_sentiment: Number(w.text_sentiment || 0) / sum,
    weight_basis: "ic_adjusted"
  };
}

module.exports = {
  applyIcWeightAdjustment
};
