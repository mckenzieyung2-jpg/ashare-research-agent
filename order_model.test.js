const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const {
  STATUS,
  resetIdsForTests,
  createOrder,
  markFilled,
  markRejected,
  createTrade
} = require("./order_model");
const { attemptFill } = require("./execution_engine");
const { feeProfile } = require("./execution_costs");
const { queuePendingOrder } = require("./paper_executor");

describe("order_model", () => {
  beforeEach(() => resetIdsForTests());

  it("filled orders produce a trade; rejected orders do not", () => {
    const order = createOrder({ action: "BUY", symbol: "600601.SH", shares: 100, signalDate: "2024-03-01" });
    assert.equal(order.status, STATUS.PENDING);
    assert.match(order.orderid, /^ord_/);

    const filled = markFilled(order, { shares: 100, price: 10.1 });
    assert.equal(filled.status, STATUS.FILLED);
    assert.equal(filled.orderid, order.orderid);
    const trade = createTrade(filled, {
      date: "2024-03-02",
      action: "BUY",
      price: 10.1,
      shares: 100,
      notional: 1010,
      fee_total: 5,
      brokerage: 5,
      stamp_duty: 0,
      slippage_rate: 0.0005,
      reference_price: 10
    }, { data_source: "unit", strategy: "multi_factor" });
    assert.equal(trade.orderid, order.orderid);
    assert.match(trade.tradeid, /^trd_/);

    const rejected = markRejected(order, "cash", "insufficient_cash");
    assert.equal(rejected.status, STATUS.REJECTED);
    assert.equal(rejected.traded, 0);
    assert.equal(rejected.reject_reason, "insufficient_cash");
  });

  it("attemptFill reject has no fill payload", () => {
    const result = attemptFill(
      { cash: 50, positions: {}, tradeDates: [] },
      {
        action: "BUY",
        symbol: "600601.SH",
        shares: 100,
        day: "2024-03-02",
        bar: { date: "2024-03-02", open: 10, high: 10.2, low: 9.9, close: 10.1, volume: 1e6 },
        prevClose: 10,
        referencePrice: 10,
        fp: feeProfile()
      }
    );
    assert.equal(result.status, STATUS.REJECTED);
    assert.equal(result.fill, null);
    assert.equal(result.order.status, STATUS.REJECTED);
  });
});

describe("paper pending orders keep orderid", () => {
  it("queuePendingOrder writes orderid and PENDING status", () => {
    const state = { cash: 10000, positions: {}, tradeDates: [], pendingOrders: [] };
    const queued = queuePendingOrder(state, {
      action: "BUY",
      symbol: "600601.SH",
      shares: 100,
      signalDate: "2024-03-01",
      queuedAt: "2024-03-01"
    });
    assert.equal(queued.status, STATUS.PENDING);
    assert.ok(queued.orderid);
    assert.equal(state.pendingOrders.length, 1);
    assert.equal(state.pendingOrders[0].orderid, queued.orderid);
    assert.equal(state.pendingOrders[0].status, "PENDING");
    assert.equal(state.pendingOrders[0].signalDate, "2024-03-01");
  });
});
