/**
 * Shared execution economics for backtest + paper trading.
 */
const config = require("./config.json");

function feeProfile(overrides = {}) {
  const ec = config.execution_costs || {};
  return {
    brokerageRate: Number(overrides.brokerageRate ?? config.brokerage_fee_rate ?? 0.0003),
    brokerageMin: Number(overrides.brokerageMin ?? config.brokerage_min_fee ?? 5),
    stampDutySellRate: Number(overrides.stampDutySellRate ?? config.stamp_duty_rate_sell ?? 0.001),
    slippageRate: Number(overrides.slippageRate ?? config.slippage_rate ?? 0.0005),
    dynamicSlippageEnabled: overrides.dynamicSlippageEnabled ?? ec.dynamic_slippage_enabled !== false
  };
}

function barLiquidity(bar) {
  if (!bar) return 0;
  if (bar.volume_usable === true && Number(bar.volume) > 0) return Number(bar.volume);
  const amount = Number(bar.amount);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

function resolveSlippageRate(bar, fp = feeProfile()) {
  const base = fp.slippageRate;
  if (!fp.dynamicSlippageEnabled) return base;
  const liq = barLiquidity(bar);
  if (!Number.isFinite(liq) || liq <= 0) return Number((base * 2.5).toFixed(6));
  if (liq < 30_000_000) return Number((base * 2.0).toFixed(6));
  if (liq < 100_000_000) return Number((base * 1.3).toFixed(6));
  return base;
}

function calcCosts(action, grossNotional, fp = feeProfile()) {
  const brokerage = Math.max(fp.brokerageMin, grossNotional * fp.brokerageRate);
  const stampDuty = action === "SELL" ? grossNotional * fp.stampDutySellRate : 0;
  const total = brokerage + stampDuty;
  return {
    brokerage: Number(brokerage.toFixed(4)),
    stamp_duty: Number(stampDuty.toFixed(4)),
    total: Number(total.toFixed(4))
  };
}

function applyExecutionPrice(action, closePrice, fp = feeProfile(), bar = null) {
  const slip = bar ? resolveSlippageRate(bar, fp) : fp.slippageRate;
  const px = action === "BUY" ? closePrice * (1 + slip) : closePrice * (1 - slip);
  return {
    price: Number(px.toFixed(4)),
    slippage_rate_applied: slip
  };
}

module.exports = {
  feeProfile,
  barLiquidity,
  resolveSlippageRate,
  calcCosts,
  applyExecutionPrice
};
