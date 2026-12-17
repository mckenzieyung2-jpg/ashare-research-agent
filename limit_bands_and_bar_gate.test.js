const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { getLimitPct } = require("./a_share_limits");
const { checkBarIntegrity, checkBarTurnover } = require("./bar_integrity");
const { attemptFill } = require("./execution_engine");
const { feeProfile } = require("./execution_costs");
const { resolveOneWordLimitClv } = require("./research/multimodal_alpha");

describe("getLimitPct board table", () => {
  it("main board is 10%", () => {
    assert.equal(getLimitPct("600601.SH", "方正科技"), 0.1);
    assert.equal(getLimitPct("000001.SZ", "平安银行"), 0.1);
  });

  it("ChiNext and STAR are 20%", () => {
    assert.equal(getLimitPct("300750.SZ", "宁德时代"), 0.2);
    assert.equal(getLimitPct("301111.SZ", "某创业板"), 0.2);
    assert.equal(getLimitPct("688111.SH", "金山办公"), 0.2);
  });

  it("ChiNext keeps 20% even when ST-flagged", () => {
    assert.equal(getLimitPct("300123.SZ", "*ST某创"), 0.2);
  });

  it("main-board ST is 5%", () => {
    assert.equal(getLimitPct("600001.SH", "*ST某股"), 0.05);
    assert.equal(getLimitPct("600002.SH", "ST某股"), 0.05);
  });

  it("does not treat a name that merely contains ST as ST", () => {
    assert.equal(getLimitPct("600003.SH", "BEST科技"), 0.1);
  });

  it("Beijing Stock Exchange is 30%", () => {
    assert.equal(getLimitPct("830799.BJ", "某北交所"), 0.3);
    assert.equal(getLimitPct("920001.BJ", "某北交所"), 0.3);
    assert.equal(getLimitPct("430047.BJ", "某北交所"), 0.3);
  });

  it("resolves the board from an unsuffixed code", () => {
    assert.equal(getLimitPct("300750", ""), 0.2);
    assert.equal(getLimitPct("600601", ""), 0.1);
  });
});

describe("one-word CLV follows the symbol's own band", () => {
  it("recognises a 5% ST limit-up board", () => {
    const bar = { open: 10.5, high: 10.5, low: 10.5, close: 10.5, symbol: "600001.SH", name: "*ST某股" };
    assert.equal(resolveOneWordLimitClv(bar, 10), 1.0);
  });

  it("recognises a 20% ChiNext limit-down board", () => {
    const bar = { open: 8, high: 8, low: 8, close: 8, symbol: "300123.SZ", name: "某创业板" };
    assert.equal(resolveOneWordLimitClv(bar, 10), -1.0);
  });

  it("keeps the 10% main-board behaviour", () => {
    const bar = { open: 11, high: 11, low: 11, close: 11, symbol: "600601.SH" };
    assert.equal(resolveOneWordLimitClv(bar, 10), 1.0);
  });
});

describe("bar integrity gate", () => {
  it("accepts a consistent bar", () => {
    assert.deepEqual(
      checkBarIntegrity({ open: 10, high: 10.5, low: 9.8, close: 10.2, volume: 1e6 }),
      { ok: true, reason: null }
    );
  });

  it("rejects a close outside the bar range", () => {
    const check = checkBarIntegrity({ open: 10, high: 10.5, low: 9.8, close: 11, volume: 1e6 });
    assert.equal(check.ok, false);
    assert.equal(check.reason, "close_outside_range");
  });

  it("rejects high below low", () => {
    const check = checkBarIntegrity({ open: 10, high: 9.5, low: 10.2, close: 10, volume: 1e6 });
    assert.equal(check.ok, false);
    assert.equal(check.reason, "high_below_low");
  });

  it("rejects missing or non-positive prices", () => {
    assert.equal(checkBarIntegrity({ open: 10, high: 10.5, low: 0, close: 10 }).reason, "non_positive_or_missing_ohlc");
    assert.equal(checkBarIntegrity({ open: 10, high: 10.5, close: 10 }).reason, "non_positive_or_missing_ohlc");
  });

  it("separates turnover from structure so a locked board keeps its own reason", () => {
    const locked = { open: 11, high: 11, low: 11, close: 11, volume: 0 };
    assert.equal(checkBarIntegrity(locked).ok, true);
    assert.equal(checkBarTurnover(locked).reason, "no_turnover");
  });

  it("counts amount as turnover when volume is unusable", () => {
    assert.equal(checkBarTurnover({ volume: 0, amount: 5e7 }).ok, true);
    assert.equal(checkBarTurnover({ volume_usable: false, volume: 1e6, amount: 5e7 }).ok, true);
  });

  it("attemptFill refuses a corrupt bar before pricing it", () => {
    const state = { cash: 10000, positions: {}, tradeDates: [] };
    const result = attemptFill(state, {
      action: "BUY",
      symbol: "600601.SH",
      shares: 100,
      day: "2024-03-04",
      bar: { date: "2024-03-04", open: 10, high: 10.2, low: 9.9, close: 12, volume: 1e6 },
      prevClose: 10,
      limitPrice: 10,
      fp: feeProfile(),
      fillMatching: "open_slip"
    });
    assert.equal(result.filled, false);
    assert.equal(result.blocked_stage, "data");
    assert.equal(result.blocked_reason, "close_outside_range");
    assert.equal(state.cash, 10000);
  });

  it("attemptFill refuses a suspended session that is not limit-locked", () => {
    const state = { cash: 10000, positions: {}, tradeDates: [] };
    const result = attemptFill(state, {
      action: "BUY",
      symbol: "600601.SH",
      shares: 100,
      day: "2024-03-04",
      bar: { date: "2024-03-04", open: 10, high: 10, low: 10, close: 10, volume: 0, amount: 0 },
      prevClose: 10,
      limitPrice: 10,
      fp: feeProfile(),
      fillMatching: "open_slip"
    });
    assert.equal(result.filled, false);
    assert.equal(result.blocked_stage, "data");
    assert.equal(result.blocked_reason, "no_turnover");
  });
});
