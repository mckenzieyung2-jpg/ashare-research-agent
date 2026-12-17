const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { resolvePaperFillContext } = require("./paper_fill_policy");
const { fillOrderAgainstState } = require("./paper_executor");
const { resolveFillMatching } = require("./fill_matching");

const SYMBOL = "600601.SH";

function sessions() {
  return [
    { date: "2024-03-01", open: 9.9, high: 10.05, low: 9.85, close: 10, volume: 1e6, amount: 1e7 },
    { date: "2024-03-04", open: 10.5, high: 10.6, low: 10.3, close: 10.4, volume: 1e6, amount: 1e7 },
    { date: "2024-03-05", open: 9.95, high: 10.2, low: 9.8, close: 10.1, volume: 1e6, amount: 1e7 }
  ];
}

function emptyState(cash = 10000) {
  return { cash, positions: {}, tradeDates: [], pendingOrders: [] };
}

describe("paper fill context", () => {
  it("first attempt fills on the session after the signal", () => {
    const bars = sessions();
    const ctx = resolvePaperFillContext(bars, "2024-03-01");
    assert.equal(ctx.status, "fillable");
    assert.equal(ctx.fill_bar.date, "2024-03-04");
    assert.equal(ctx.reference_price, 10.5);
    assert.equal(ctx.prev_close, 10);
  });

  it("a retry advances the fill bar but keeps the signal-close limit", () => {
    const bars = sessions();
    const ctx = resolvePaperFillContext(bars, "2024-03-01", { afterDate: "2024-03-04" });
    assert.equal(ctx.status, "fillable");
    assert.equal(ctx.fill_bar.date, "2024-03-05");
    assert.equal(ctx.reference_price, 9.95);
    assert.equal(ctx.prev_close, 10, "limit must stay pinned to the signal-day close");
  });

  it("waits instead of fabricating a limit when the signal close is unusable", () => {
    const bars = [
      { date: "2024-03-01", open: 9.9, high: 10.05, low: 9.85, close: null },
      { date: "2024-03-04", open: 10.5, high: 10.6, low: 10.3, close: 10.4 }
    ];
    const ctx = resolvePaperFillContext(bars, "2024-03-01");
    assert.equal(ctx.status, "pending");
    assert.equal(ctx.pending_reason, "signal_close_unavailable");
    assert.equal(ctx.fill_bar, null);
  });

  it("reports the configured matching mode instead of a hardcoded label", () => {
    const ctx = resolvePaperFillContext(sessions(), "2024-03-01");
    assert.equal(ctx.fill_matching, resolveFillMatching());
    assert.equal(ctx.fill_policy, ctx.fill_matching === "open_slip" ? "t1_open" : "t1_bar_cross");
  });
});

describe("paper order lifecycle matches the backtest one-shot default", () => {
  it("an uncrossed bar_cross limit is a terminal rejection, not a silent retry", () => {
    const bars = sessions();
    const state = emptyState();
    const ctx = resolvePaperFillContext(bars, "2024-03-01", { fillMatching: "bar_cross" });
    const result = fillOrderAgainstState(
      state,
      "BUY",
      SYMBOL,
      100,
      ctx,
      { bar: bars[1], bars, source: "unit" },
      "2024-03-04",
      { skipJournal: true, skipSignal: true, attemptsUsed: 1 }
    );
    assert.equal(result.ok, false);
    assert.equal(result.blocked_stage, "match");
    assert.equal(result.pending_retry, false, "default fill_ttl_sessions=1 must not promise a retry");
    assert.equal(result.attempts, 1);
    assert.equal(result.fill_ttl_sessions, 1);
    assert.ok(result.rejected_order);
    assert.equal(result.rejected_order.status, "REJECTED");
    assert.equal(state.cash, 10000);
    assert.equal(state.positions[SYMBOL], undefined);
  });

  it("a limit-up locked session rejects at the liquidity stage", () => {
    const bars = sessions();
    bars[1] = { date: "2024-03-04", open: 11, high: 11, low: 11, close: 11, volume: 0 };
    const state = emptyState();
    const ctx = resolvePaperFillContext(bars, "2024-03-01");
    const result = fillOrderAgainstState(
      state,
      "BUY",
      SYMBOL,
      100,
      ctx,
      { bar: bars[1], bars, source: "unit" },
      "2024-03-04",
      { skipJournal: true, skipSignal: true, attemptsUsed: 1 }
    );
    assert.equal(result.ok, false);
    assert.equal(result.blocked_stage, "liquidity");
    assert.equal(result.pending_retry, false);
    assert.equal(state.cash, 10000);
  });

  it("a crossed limit fills and reports the matching mode it used", () => {
    const bars = sessions();
    bars[1] = { date: "2024-03-04", open: 9.8, high: 10.1, low: 9.7, close: 9.9, volume: 1e6, amount: 1e7 };
    const state = emptyState();
    const ctx = resolvePaperFillContext(bars, "2024-03-01");
    const result = fillOrderAgainstState(
      state,
      "BUY",
      SYMBOL,
      100,
      ctx,
      { bar: bars[1], bars, source: "unit" },
      "2024-03-04",
      { skipJournal: true, skipSignal: true, attemptsUsed: 1 }
    );
    assert.equal(result.ok, true);
    assert.equal(result.order.fill_policy, ctx.fill_policy);
    assert.equal(state.positions[SYMBOL].shares, 100);
    assert.ok(state.cash < 10000);
  });
});
