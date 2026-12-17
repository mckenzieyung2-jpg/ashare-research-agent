"use strict";

const { allocatePortfolio } = require("../portfolio_allocator");

function summarize(allocation) {
  const weights = allocation?.weights || [];
  const sectors = new Map();
  for (const row of weights) {
    const sector = row.sector || "unknown";
    sectors.set(sector, (sectors.get(sector) || 0) + Number(row.weight || 0));
  }
  return {
    symbol_count: weights.length,
    allocated_weight_sum: allocation?.allocated_weight_sum ?? null,
    remainder_cash_weight: allocation?.remainder_cash_weight ?? null,
    hhi: allocation?.portfolio_risk?.hhi ?? null,
    portfolio_atr_risk: allocation?.allocation_summary?.portfolio_atr_risk ?? null,
    maximum_sector_weight_observed: sectors.size ? Math.max(...sectors.values()) : null,
    weights
  };
}

function buildPortfolioShadowValidation(candidates, options = {}) {
  const shared = {
    barsBySymbol: options.barsBySymbol,
    max_symbols: options.max_symbols,
    max_weight_per_asset: options.max_weight_per_asset,
    max_sector_weight: options.max_sector_weight,
    atr_risk_budget: options.atr_risk_budget
  };
  const modes = ["equal_weight", "inverse_vol", "risk_parity_lite"];
  const baselines = Object.fromEntries(modes.map((mode) => [mode, summarize(
    allocatePortfolio(candidates, { ...shared, mode })
  )]));
  const external = options.skfolio_result || null;
  return {
    schema: "portfolio_shadow_validation.v1",
    generated_at: new Date().toISOString(),
    research_only: true,
    allocation_authority_changed: false,
    baselines,
    skfolio_shadow: external
      ? { available: true, runtime_dependency: false, result: external }
      : { available: false, runtime_dependency: false, reason: "offline_skfolio_result_not_provided" },
    interpretation: "Shadow allocations compare construction risk only and never replace Gabriella recommendation weights."
  };
}

module.exports = { buildPortfolioShadowValidation, summarize };
