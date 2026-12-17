const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { matchBarCross, resolveFillPrice, FILL_MATCHING } = require("./fill_matching");
const { attemptFill } = require("./execution_engine");
const { feeProfile } = require("./execution_costs");

describe("fill_matching bar_cross", () => {
  it("BUY gaps up without trading the signal close and does not fill", () => {
    const bar = { open: 10.5, high: 10.6, low: 10.3, close: 10.4, volume: 1e6 };
    const result = matchBarCross("BUY", bar, 10, { symbol: "600601.SH", limitPrice: 10 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "limit_not_crossed");
  });

  it("BUY fills at min(limit, open) when the bar trades through the limit", () => {
    const bar = { open: 9.8, high: 10.1, low: 9.7, close: 9.9, volume: 1e6 };
    const result = matchBarCross("BUY", bar, 10, { symbol: "600601.SH", limitPrice: 10 });
    assert.equal(result.ok, true);
    assert.equal(result.raw_price, 9.8);
  });

  it("BUY opening at limit-up is unfillable even if the board later trades", () => {
    const bar = { open: 11, high: 11, low: 10.4, close: 10.6, volume: 2e6 };
    const result = matchBarCross("BUY", bar, 10, { symbol: "600601.SH", limitPrice: 10 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "limit_up_open_unfillable");
  });

  it("SELL gaps down without trading the signal close and does not fill", () => {
    const bar = { open: 9.5, high: 9.7, low: 9.4, close: 9.6, volume: 1e6 };
    const result = matchBarCross("SELL", bar, 10, { symbol: "600601.SH", limitPrice: 10 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "limit_not_crossed");
  });

  it("SELL opening at limit-down is unfillable even if the board later trades", () => {
    const bar = { open: 9, high: 9.6, low: 9, close: 9.2, volume: 2e6 };
    const result = matchBarCross("SELL", bar, 10, { symbol: "600601.SH", limitPrice: 10 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "limit_down_open_unfillable");
  });

  it("open_slip still uses the next open", () => {
    const bar = { open: 10.5, high: 10.6, low: 10.3, close: 10.4 };
    const result = resolveFillPrice("BUY", bar, 10, {
      fillMatching: FILL_MATCHING.OPEN_SLIP,
      referencePrice: 10.5
    });
    assert.equal(result.ok, true);
    assert.equal(result.raw_price, 10.5);
    assert.equal(result.fill_rule, "next_bar_open");
  });

  it("attemptFill does not mutate state when the limit is not crossed", () => {
    const state = { cash: 10000, positions: {}, tradeDates: [] };
    const result = attemptFill(state, {
      action: "BUY",
      symbol: "600601.SH",
      shares: 100,
      day: "2024-03-02",
      bar: { date: "2024-03-02", open: 10.5, high: 10.6, low: 10.3, close: 10.4, volume: 1e6 },
      prevClose: 10,
      limitPrice: 10,
      fp: feeProfile(),
      fillMatching: "bar_cross"
    });
    assert.equal(result.filled, false);
    assert.equal(result.blocked_stage, "match");
    assert.equal(state.cash, 10000);
  });

  it("slippage never pushes a BUY above its own limit", () => {
    const state = { cash: 10000, positions: {}, tradeDates: [] };
    const result = attemptFill(state, {
      action: "BUY",
      symbol: "600601.SH",
      shares: 100,
      day: "2024-03-02",
      bar: { date: "2024-03-02", open: 9.999, high: 10.2, low: 9.9, close: 10.1, volume: 1e6, amount: 5e7 },
      prevClose: 10,
      limitPrice: 10,
      fp: feeProfile(),
      fillMatching: "bar_cross"
    });
    assert.equal(result.filled, true);
    assert.equal(result.price, 10, "clamped to the limit instead of 9.999 * (1 + slippage)");
    assert.equal(result.fill.slippage_clamped_at_limit, true);
  });

  it("slippage still applies when the fill is comfortably inside the limit", () => {
    const state = { cash: 10000, positions: {}, tradeDates: [] };
    const result = attemptFill(state, {
      action: "BUY",
      symbol: "600601.SH",
      shares: 100,
      day: "2024-03-02",
      bar: { date: "2024-03-02", open: 9.5, high: 10.2, low: 9.4, close: 10.1, volume: 1e6, amount: 5e7 },
      prevClose: 10,
      limitPrice: 10,
      fp: feeProfile(),
      fillMatching: "bar_cross"
    });
    assert.equal(result.filled, true);
    assert.ok(result.price > 9.5 && result.price < 10);
    assert.equal(result.fill.slippage_clamped_at_limit, false);
  });

  it("open_slip fills keep unclamped slippage", () => {
    const state = { cash: 10000, positions: {}, tradeDates: [] };
    const result = attemptFill(state, {
      action: "BUY",
      symbol: "600601.SH",
      shares: 100,
      day: "2024-03-02",
      bar: { date: "2024-03-02", open: 10.5, high: 10.6, low: 10.3, close: 10.4, volume: 1e6, amount: 5e7 },
      prevClose: 10,
      limitPrice: 10,
      referencePrice: 10.5,
      fp: feeProfile(),
      fillMatching: "open_slip"
    });
    assert.equal(result.filled, true);
    assert.ok(result.price > 10.5, "open_slip has no limit semantics to clamp against");
    assert.equal(result.fill.slippage_clamped_at_limit, false);
  });
});
