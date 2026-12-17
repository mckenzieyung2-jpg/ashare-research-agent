const PRICE_SEMANTICS = Object.freeze({
  RAW: "raw",
  ADJUSTED: "adjusted",
  TOTAL_RETURN: "total_return"
});

const RESEARCH_USE_CASES = new Set([
  "backtest", "alpha_research", "scan", "mtf", "signal", "ml_alpha", "research"
]);

function resolvePriceSemantics(options = {}) {
  const explicit = options.priceSemantics || options.price_semantics;
  const useCase = String(options.useCase || options.use_case || "").trim().toLowerCase();
  const requested = explicit || (RESEARCH_USE_CASES.has(useCase) ? PRICE_SEMANTICS.ADJUSTED : PRICE_SEMANTICS.RAW);
  if (!Object.values(PRICE_SEMANTICS).includes(requested)) {
    throw new Error(`Unsupported price semantics: ${requested}`);
  }
  if (requested === PRICE_SEMANTICS.TOTAL_RETURN) {
    throw new Error(
      "total_return price semantics unavailable: a point-in-time cash-dividend/corporate-action stream is required; adjusted prices are not a total-return substitute"
    );
  }
  return {
    requested,
    effective: requested,
    use_case: useCase || null,
    includes_cash_dividends: false,
    tradable_price: requested === PRICE_SEMANTICS.RAW,
    research_price: requested === PRICE_SEMANTICS.ADJUSTED,
    adjustment: requested === PRICE_SEMANTICS.ADJUSTED ? "forward_adjusted_qfq" : "none"
  };
}

function akshareAdjust(priceSemantics) {
  return priceSemantics.effective === PRICE_SEMANTICS.ADJUSTED ? "qfq" : "";
}

function baostockAdjustFlag(priceSemantics) {
  return priceSemantics.effective === PRICE_SEMANTICS.ADJUSTED ? "2" : "3";
}

module.exports = {
  PRICE_SEMANTICS,
  resolvePriceSemantics,
  akshareAdjust,
  baostockAdjustFlag
};
