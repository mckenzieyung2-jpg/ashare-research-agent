const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { attemptFill } = require("./execution_engine");
const { feeProfile } = require("./execution_costs");
const { _internals } = require("./backtest");
const { fillOrderAgainstState } = require("./paper_executor");
const { resetIdsForTests } = require("./order_model");

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function liquidBar(overrides = {}) {
  return {
    date: "2024-03-02",
    open: 10.1,
    high: 10.3,
    low: 10.0,
    close: 10.2,
    volume: 2_000_000,
    amount: 20_000_000,
    ...overrides
  };
}

function emptyState(cash = 10000) {
  return { cash, positions: {}, tradeDates: [] };
}

describe("execution_engine", () => {
  beforeEach(() => resetIdsForTests());

  const fp = feeProfile();
  const bar = liquidBar();
  const symbol = "600601.SH";

  it("BUY and SELL fill the same through tryBuy/trySell and fillOrderAgainstState", () => {
    const buyStateA = emptyState();
    const buyStateB = emptyState();
    const buyTrades = [];
    const buyDecision = _internals.tryBuy(
      buyStateA,
      symbol,
      bar.date,
      bar,
      10.0,
      "unit",
      buyTrades,
      "multi_factor",
      fp,
      { compositeRegime: "sideways", buySizeMultiplier: 1 },
      { referencePrice: bar.open, signalDate: "2024-03-01", fillMatching: "open_slip" }
    );
    const paperBuy = fillOrderAgainstState(
      buyStateB,
      "BUY",
      symbol,
      100,
      {
        status: "fillable",
        signal_date: "2024-03-01",
        fill_bar: bar,
        reference_price: bar.open,
        prev_close: 10.0
      },
      { bar, bars: [bar], source: "unit" },
      bar.date,
      { skipJournal: true, skipSignal: true, fillMatching: "open_slip" }
    );

    assert.equal(buyDecision.filled, true);
    assert.equal(paperBuy.ok, true);
    assert.equal(buyDecision.price, paperBuy.order.price);
    assert.equal(buyDecision.shares, paperBuy.order.shares);
    assert.equal(buyStateA.cash, buyStateB.cash);
    assert.equal(buyStateA.positions[symbol].shares, buyStateB.positions[symbol].shares);
    assert.equal(buyTrades[0].fee_total, paperBuy.order.fee_total);

    const sellStateA = clone(buyStateA);
    sellStateA.positions[symbol].sameDayLockedShares = 0;
    sellStateA.positions[symbol].availableToSellShares = 100;
    sellStateA.positions[symbol].lastBuyDate = "2024-03-01";
    const sellStateB = clone(sellStateA);
    const sellTrades = [];
    const sellBar = liquidBar({ date: "2024-03-03", open: 10.4, high: 10.6, low: 10.3, close: 10.5 });
    const sellDecision = _internals.trySell(
      sellStateA,
      symbol,
      sellBar.date,
      sellBar,
      10.2,
      "unit",
      sellTrades,
      "multi_factor",
      fp,
      { referencePrice: sellBar.open, signalDate: bar.date, fillMatching: "open_slip" }
    );
    const paperSell = fillOrderAgainstState(
      sellStateB,
      "SELL",
      symbol,
      100,
      {
        status: "fillable",
        signal_date: bar.date,
        fill_bar: sellBar,
        reference_price: sellBar.open,
        prev_close: 10.2
      },
      { bar: sellBar, bars: [sellBar], source: "unit" },
      sellBar.date,
      { skipJournal: true, skipSignal: true, fillMatching: "open_slip" }
    );
    assert.equal(sellDecision.filled, true);
    assert.equal(paperSell.ok, true);
    assert.equal(sellDecision.price, paperSell.order.price);
    assert.equal(sellDecision.shares, paperSell.order.shares);
    assert.equal(sellStateA.cash, sellStateB.cash);
    assert.equal(sellStateA.positions[symbol] || null, sellStateB.positions[symbol] || null);
    assert.equal(sellTrades[0].fee_total, paperSell.order.fee_total);
  });

  it("limit-up locked bar rejects BUY without mutating cash or position", () => {
    const state = emptyState();
    const locked = {
      date: "2024-03-02",
      open: 11,
      high: 11,
      low: 11,
      close: 11,
      volume: 0
    };
    const result = attemptFill(state, {
      action: "BUY",
      symbol,
      shares: 100,
      day: locked.date,
      bar: locked,
      prevClose: 10,
      referencePrice: 11,
      fp,
      fillMatching: "open_slip"
    });
    assert.equal(result.filled, false);
    assert.equal(result.blocked_stage, "liquidity");
    assert.equal(state.cash, 10000);
    assert.equal(state.positions[symbol], undefined);
  });

  it("insufficient cash rejects BUY without mutating state", () => {
    const state = emptyState(50);
    const result = attemptFill(state, {
      action: "BUY",
      symbol,
      shares: 100,
      day: bar.date,
      bar,
      prevClose: 10,
      referencePrice: bar.open,
      fp,
      fillMatching: "open_slip"
    });
    assert.equal(result.filled, false);
    assert.ok(result.blocked_stage === "cash" || result.blocked_stage === "risk");
    assert.equal(state.cash, 50);
    assert.equal(state.positions[symbol], undefined);
  });

  it("T+1 locked sell rejects without reducing shares", () => {
    const state = {
      cash: 10000,
      tradeDates: [],
      positions: {
        [symbol]: {
          shares: 100,
          avgPrice: 10,
          lastBuyDate: bar.date,
          sameDayLockedShares: 100,
          availableToSellShares: 0
        }
      }
    };
    const result = attemptFill(state, {
      action: "SELL",
      symbol,
      shares: 100,
      day: bar.date,
      bar,
      prevClose: 10,
      referencePrice: bar.open,
      fp,
      fillMatching: "open_slip"
    });
    assert.equal(result.filled, false);
    assert.equal(result.blocked_stage, "t1_lock");
    assert.equal(state.positions[symbol].shares, 100);
  });
});
