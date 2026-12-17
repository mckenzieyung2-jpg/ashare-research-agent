/**
 * Fill-bar sanity gate.
 *
 * A bar that is internally inconsistent (close outside [low, high], high below
 * low, non-positive prices) or that shows no turnover at all cannot produce an
 * honest fill. Rejecting it is better than matching against corrupt data and
 * reporting the result as a trade.
 */
const config = require("./config.json");

const EPS = 1e-6;

function gateEnabled(override) {
  if (override != null) return override !== false;
  return (config.execution_constraints || {}).bar_integrity_gate !== false;
}

function turnover(bar) {
  const volume = Number(bar.volume);
  const amount = Number(bar.amount);
  if (Number.isFinite(volume) && volume > 0 && bar.volume_usable !== false) return volume;
  if (Number.isFinite(amount) && amount > 0) return amount;
  return 0;
}

/**
 * Structural OHLC consistency only. Turnover is checked separately, because a
 * zero-volume bar on a locked limit board is a market state (liquidity), not
 * corrupt data, and must keep its own rejection reason.
 *
 * @returns {{ok: boolean, reason: string|null}}
 */
function checkBarIntegrity(bar, options = {}) {
  if (!gateEnabled(options.enabled)) return { ok: true, reason: null };
  if (!bar || typeof bar !== "object") return { ok: false, reason: "missing_bar" };

  const open = Number(bar.open);
  const high = Number(bar.high);
  const low = Number(bar.low);
  const close = Number(bar.close);
  if (![open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) {
    return { ok: false, reason: "non_positive_or_missing_ohlc" };
  }
  if (high + EPS < low) return { ok: false, reason: "high_below_low" };
  if (open < low - EPS || open > high + EPS) return { ok: false, reason: "open_outside_range" };
  if (close < low - EPS || close > high + EPS) return { ok: false, reason: "close_outside_range" };
  return { ok: true, reason: null };
}

/** A bar with no volume and no amount never traded, so nothing can fill on it. */
function checkBarTurnover(bar, options = {}) {
  if (!gateEnabled(options.enabled)) return { ok: true, reason: null };
  if (turnover(bar || {}) > 0) return { ok: true, reason: null };
  return { ok: false, reason: "no_turnover" };
}

module.exports = {
  checkBarIntegrity,
  checkBarTurnover
};
