const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveBuyBudget,
  resolveBuyShares,
  resolveSellShares,
  resolveSizingMode
} = require("./position_sizing");
const { attemptFill } = require("./execution_engine");
const { checkRisk } = require("./risk_governor");
const { feeProfile } = require("./execution_costs");

const SYMBOL = "600601.SH";
const QUOTE = { quoteFetcher: () => ({ bar: { close: 5 }, source: "unit" }) };

function bar(open, close = open) {
  return {
    date: "2024-03-04",
    open,
    high: Number((open * 1.02).toFixed(4)),
    low: Number((open * 0.98).toFixed(4)),
    close,
    volume: 1e6,
    amount: 1e7
  };
}

describe("resolveBuyBudget", () => {
  it("reports every ceiling and which one binds", () => {
    const budget = resolveBuyBudget({ cash: 10000, positions: {} }, SYMBOL, QUOTE);
    assert.deepEqual(budget.limits, {
      single_trade_notional: 2000,
      symbol_position: 2500,
      total_position: 7000,
      cash_after_reserve: 8000
    });
    assert.equal(budget.budget_cny, 2000);
    assert.equal(budget.binding_limit, "single_trade_notional");
  });

  it("shrinks the symbol headroom by what is already held", () => {
    const state = { cash: 5000, positions: { [SYMBOL]: { shares: 400, avgPrice: 5, market_price: 5 } } };
    const budget = resolveBuyBudget(state, SYMBOL, QUOTE);
    assert.equal(budget.equity, 7000);
    assert.equal(budget.limits.symbol_position, Number((0.25 * 7000 - 2000).toFixed(2)));
    assert.equal(budget.binding_limit, "symbol_position");
  });
});

describe("resolveBuyShares", () => {
  it("fixed_lot keeps the caller's share count", () => {
    const sized = resolveBuyShares({ cash: 10000, positions: {} }, SYMBOL, 5, 100, {
      ...QUOTE,
      mode: "fixed_lot"
    });
    assert.equal(sized.shares, 100);
    assert.equal(sized.resized, false);
    assert.equal(sized.binding_limit, "single_trade_notional");
  });

  it("risk_budget fills the budget in whole lots", () => {
    const sized = resolveBuyShares({ cash: 10000, positions: {} }, SYMBOL, 5, 100, {
      ...QUOTE,
      mode: "risk_budget"
    });
    // 2000 budget less a 5 CNY commission floor buys 3 lots at 5.00, not 4.
    assert.equal(sized.shares, 300);
    assert.equal(sized.resized, true);
  });

  it("risk_budget still refuses a name whose minimum lot breaks the cap", () => {
    const sized = resolveBuyShares({ cash: 10000, positions: {} }, SYMBOL, 25, 100, {
      ...QUOTE,
      mode: "risk_budget"
    });
    assert.equal(sized.shares, 0, "one 100-share lot of a 25 CNY name costs 2500 > 2000");
    assert.equal(sized.binding_limit, "single_trade_notional");
  });

  it("defaults to fixed_lot so stored backtests stay comparable", () => {
    assert.equal(resolveSizingMode(), "fixed_lot");
  });
});

describe("resolveSellShares", () => {
  const state = { cash: 0, positions: { [SYMBOL]: { shares: 300, availableToSellShares: 300 } } };

  it("fixed_lot keeps the historical one-lot exit", () => {
    assert.equal(resolveSellShares(state, SYMBOL, "fixed_lot"), 100);
  });

  it("risk_budget exits the whole sellable position", () => {
    assert.equal(resolveSellShares(state, SYMBOL, "risk_budget"), 300);
  });

  it("risk_budget respects the T+1 lock on part of the position", () => {
    const locked = { positions: { [SYMBOL]: { shares: 300, availableToSellShares: 100 } } };
    assert.equal(resolveSellShares(locked, SYMBOL, "risk_budget"), 100);
  });

  it("falls back to one lot when there is nothing to size against", () => {
    assert.equal(resolveSellShares({ positions: {} }, SYMBOL, "risk_budget"), 100);
  });
});

describe("attemptFill sizing", () => {
  it("risk_budget scales the order up to the budget", () => {
    const state = { cash: 10000, positions: {}, tradeDates: [] };
    const result = attemptFill(state, {
      action: "BUY",
      symbol: SYMBOL,
      shares: 100,
      day: "2024-03-04",
      bar: bar(5),
      prevClose: 5,
      referencePrice: 5,
      limitPrice: 5,
      fillMatching: "open_slip",
      sizingMode: "risk_budget",
      fp: feeProfile(),
      quoteFetcher: () => ({ bar: { close: 5 }, source: "unit" })
    });
    assert.equal(result.filled, true);
    assert.equal(result.shares, 300);
    assert.equal(result.sizing.mode, "risk_budget");
  });

  it("names the binding ceiling when no lot fits", () => {
    const state = { cash: 10000, positions: {}, tradeDates: [] };
    const result = attemptFill(state, {
      action: "BUY",
      symbol: SYMBOL,
      shares: 100,
      day: "2024-03-04",
      bar: bar(25),
      prevClose: 25,
      referencePrice: 25,
      limitPrice: 25,
      fillMatching: "open_slip",
      sizingMode: "risk_budget",
      fp: feeProfile(),
      quoteFetcher: () => ({ bar: { close: 25 }, source: "unit" })
    });
    assert.equal(result.filled, false);
    assert.equal(result.blocked_stage, "sizing");
    assert.equal(result.blocked_reason, "no_budget_for_one_lot:single_trade_notional");
    assert.equal(state.cash, 10000);
  });

  it("fixed_lot leaves the requested lot alone", () => {
    const state = { cash: 10000, positions: {}, tradeDates: [] };
    const result = attemptFill(state, {
      action: "BUY",
      symbol: SYMBOL,
      shares: 100,
      day: "2024-03-04",
      bar: bar(5),
      prevClose: 5,
      referencePrice: 5,
      limitPrice: 5,
      fillMatching: "open_slip",
      fp: feeProfile(),
      quoteFetcher: () => ({ bar: { close: 5 }, source: "unit" })
    });
    assert.equal(result.filled, true);
    assert.equal(result.shares, 100);
    assert.equal(result.sizing.mode, "fixed_lot");
  });
});

describe("risk governor accounting", () => {
  it("counts fees against the cash reserve", () => {
    const order = { action: "BUY", symbol: SYMBOL, shares: 100, price: 80, notional: 8000, fee_total: 5 };
    const state = { cash: 10000, positions: {}, tradeDates: [] };
    const withoutFees = checkRisk({ ...order, notional: 8000, fee_total: 0 }, state, "2024-03-04", QUOTE);
    const withFees = checkRisk({ ...order, notional: 8000, fee_total: 5 }, state, "2024-03-04", QUOTE);
    assert.equal(withoutFees.checks.minCashReservePct, true);
    assert.equal(withFees.checks.minCashReservePct, false);
  });

  it("exposes binding limits on BUY rejections", () => {
    const result = checkRisk(
      { action: "BUY", symbol: SYMBOL, shares: 100, price: 25, notional: 2500 },
      { cash: 10000, positions: {}, tradeDates: [] },
      "2024-03-04",
      QUOTE
    );
    assert.equal(result.pass, false);
    assert.equal(result.binding_limits.binding_limit, "single_trade_notional");
    assert.equal(result.binding_limits.budget_cny, 2000);
  });
});
