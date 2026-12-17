/**
 * Scanner-facing indicator helpers (delegates to indicators.js).
 */
const { ema, stddev, computeScannerIndicators } = require("./indicators");

function computeIndicators(bars) {
  return computeScannerIndicators(bars);
}

module.exports = {
  ema,
  stddev,
  computeIndicators
};
