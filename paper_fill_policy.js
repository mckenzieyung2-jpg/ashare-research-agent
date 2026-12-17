/**
 * Paper fill policy — must match backtest: signal after T close, fill on the next session.
 *
 * The limit price stays pinned to the signal-bar close. Only the fill bar advances,
 * so a retry (fill_ttl_sessions > 1) never re-runs the same historical bar.
 */
const { resolveFillMatching, fillRuleForMatching, FILL_RULE } = require("./fill_matching");

function fillPolicyLabel(matching) {
  return fillRuleForMatching(matching) === FILL_RULE.NEXT_BAR_OPEN ? "t1_open" : "t1_bar_cross";
}

function resolvePaperFillContext(bars, signalDate, options = {}) {
  const sorted = (Array.isArray(bars) ? bars : [])
    .filter((bar) => bar && bar.date)
    .slice()
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const signal = String(signalDate || "").slice(0, 10);
  const after = String(options.afterDate || signal).slice(0, 10);
  const fillBar = sorted.find((bar) => String(bar.date).slice(0, 10) > after) || null;
  const signalBar =
    [...sorted].reverse().find((bar) => String(bar.date).slice(0, 10) <= signal) || null;
  const signalClose = signalBar ? Number(signalBar.close) : NaN;
  const prevClose = Number.isFinite(signalClose) && signalClose > 0 ? signalClose : null;
  const matching = resolveFillMatching(options.fillMatching);
  const base = {
    fill_policy: fillPolicyLabel(matching),
    fill_matching: matching,
    signal_date: signal,
    signal_bar: signalBar,
    prev_close: prevClose,
    searched_after: after
  };

  if (!fillBar || !Number.isFinite(Number(fillBar.open))) {
    return {
      ...base,
      status: "pending",
      pending_reason: "next_session_bar_unavailable",
      fill_bar: null,
      reference_price: null
    };
  }
  // Without the signal close there is no limit price and no limit-up/down band:
  // wait for usable data instead of falling back to the fill bar's own open.
  if (prevClose == null) {
    return {
      ...base,
      status: "pending",
      pending_reason: "signal_close_unavailable",
      fill_bar: null,
      reference_price: null
    };
  }
  return {
    ...base,
    status: "fillable",
    fill_bar: fillBar,
    reference_price: Number(fillBar.open)
  };
}

module.exports = {
  resolvePaperFillContext,
  fillPolicyLabel
};
