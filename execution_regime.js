/**
 * One stamp describing the execution assumptions behind a simulated result.
 *
 * Returns from different fill regimes are not comparable, so every artifact
 * that reports performance carries this alongside the numbers.
 */
const config = require("./config.json");
const { resolveFillMatching, fillRuleForMatching } = require("./fill_matching");
const { resolveSizingMode } = require("./position_sizing");

/** Sessions an order may attempt a fill before it is rejected for good. */
function fillTtlSessions(override) {
  const raw = Number(override ?? (config.execution_constraints || {}).fill_ttl_sessions);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

function executionRegime(options = {}) {
  const constraints = config.execution_constraints || {};
  const matching = resolveFillMatching(options.fillMatching);
  return {
    signal_timing: "bar_close",
    fill_rule: fillRuleForMatching(matching),
    fill_matching: matching,
    position_sizing: resolveSizingMode(options.sizingMode),
    fill_ttl_sessions: fillTtlSessions(options.fillTtlSessions),
    // Alias kept for older portfolio assertions that used the plural form.
    fills_ttl_sessions: fillTtlSessions(options.fillTtlSessions),
    t1_enabled: constraints.t1_enabled !== false,
    limit_up_down_enabled: constraints.limit_up_down_enabled !== false
  };
}

module.exports = {
  executionRegime,
  fillTtlSessions
};
