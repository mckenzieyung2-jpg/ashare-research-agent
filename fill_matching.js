/**
 * A-share bar matching for T+1 fills.
 *
 * open_slip: fill at next open ± slippage (legacy).
 * bar_cross: limit at signal close; fill only if the T+1 bar trades through it.
 *            Opening at the daily limit is treated as an unfillable auction.
 */
const config = require("./config.json");
const { getLimitPct, calcLimitPrices, nearLimit } = require("./a_share_limits");

const FILL_MATCHING = {
  OPEN_SLIP: "open_slip",
  BAR_CROSS: "bar_cross"
};

const FILL_RULE = {
  NEXT_BAR_OPEN: "next_bar_open",
  T1_BAR_CROSS: "t1_bar_cross"
};

function defaultFillMatching() {
  const raw = String((config.execution_constraints || {}).fill_matching || FILL_MATCHING.BAR_CROSS).toLowerCase();
  return raw === FILL_MATCHING.OPEN_SLIP ? FILL_MATCHING.OPEN_SLIP : FILL_MATCHING.BAR_CROSS;
}

function fillRuleForMatching(mode) {
  return mode === FILL_MATCHING.OPEN_SLIP ? FILL_RULE.NEXT_BAR_OPEN : FILL_RULE.T1_BAR_CROSS;
}

function resolveFillMatching(override) {
  if (override === FILL_MATCHING.OPEN_SLIP || override === FILL_MATCHING.BAR_CROSS) return override;
  return defaultFillMatching();
}

function matchBarCross(action, bar, prevClose, options = {}) {
  const side = String(action || "").toUpperCase();
  const open = Number(bar?.open);
  const high = Number(bar?.high);
  const low = Number(bar?.low);
  const limitPrice = Number(options.limitPrice ?? prevClose);
  const name = options.name;
  const symbol = options.symbol;

  if (!Number.isFinite(open) || open <= 0) {
    return { ok: false, blocked_stage: "reference_price", reason: "invalid_reference_price" };
  }

  const { limitUp, limitDown } = calcLimitPrices(prevClose, getLimitPct(symbol, name));
  if (side === "BUY" && nearLimit(open, limitUp)) {
    return {
      ok: false,
      blocked_stage: "match",
      reason: "limit_up_open_unfillable",
      limit_price: Number.isFinite(limitPrice) ? limitPrice : null,
      limit_up: limitUp,
      limit_down: limitDown
    };
  }
  if (side === "SELL" && nearLimit(open, limitDown)) {
    return {
      ok: false,
      blocked_stage: "match",
      reason: "limit_down_open_unfillable",
      limit_price: Number.isFinite(limitPrice) ? limitPrice : null,
      limit_up: limitUp,
      limit_down: limitDown
    };
  }

  if (!Number.isFinite(limitPrice) || limitPrice <= 0) {
    return { ok: false, blocked_stage: "match", reason: "invalid_limit_price" };
  }

  if (side === "BUY") {
    if (!(Number.isFinite(low) && low > 0 && limitPrice >= low)) {
      return {
        ok: false,
        blocked_stage: "match",
        reason: "limit_not_crossed",
        limit_price: limitPrice,
        bar_low: Number.isFinite(low) ? low : null,
        bar_high: Number.isFinite(high) ? high : null
      };
    }
    return {
      ok: true,
      raw_price: Math.min(limitPrice, open),
      limit_price: limitPrice,
      bar_low: low,
      bar_high: Number.isFinite(high) ? high : null
    };
  }

  if (!(Number.isFinite(high) && high > 0 && limitPrice <= high)) {
    return {
      ok: false,
      blocked_stage: "match",
      reason: "limit_not_crossed",
      limit_price: limitPrice,
      bar_low: Number.isFinite(low) ? low : null,
      bar_high: Number.isFinite(high) ? high : null
    };
  }
  return {
    ok: true,
    raw_price: Math.max(limitPrice, open),
    limit_price: limitPrice,
    bar_low: Number.isFinite(low) ? low : null,
    bar_high: high
  };
}

/**
 * Resolve the pre-slippage fill price.
 * open_slip uses the next-bar open; bar_cross uses signal-close limit vs T+1 high/low.
 */
function resolveFillPrice(action, bar, prevClose, options = {}) {
  const mode = resolveFillMatching(options.fillMatching);
  const fillRule = fillRuleForMatching(mode);
  if (mode === FILL_MATCHING.OPEN_SLIP) {
    const open = Number(options.referencePrice ?? bar?.open);
    if (!Number.isFinite(open) || open <= 0) {
      return { ok: false, blocked_stage: "reference_price", reason: "invalid_reference_price", fill_rule: fillRule, matching: mode };
    }
    return {
      ok: true,
      raw_price: open,
      limit_price: Number.isFinite(Number(options.limitPrice ?? prevClose)) ? Number(options.limitPrice ?? prevClose) : null,
      fill_rule: fillRule,
      matching: mode
    };
  }
  const crossed = matchBarCross(action, bar, prevClose, options);
  return { ...crossed, fill_rule: fillRule, matching: mode };
}

module.exports = {
  FILL_MATCHING,
  FILL_RULE,
  defaultFillMatching,
  fillRuleForMatching,
  resolveFillMatching,
  matchBarCross,
  resolveFillPrice
};
