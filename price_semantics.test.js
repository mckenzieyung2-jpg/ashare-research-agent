const test = require("node:test");
const assert = require("node:assert/strict");
const { resolvePriceSemantics, akshareAdjust, baostockAdjustFlag } = require("./price_semantics");

test("research defaults to adjusted while execution-facing data defaults to raw", () => {
  const research = resolvePriceSemantics({ useCase: "backtest" });
  const quote = resolvePriceSemantics({ useCase: "quote" });
  assert.equal(research.effective, "adjusted");
  assert.equal(research.tradable_price, false);
  assert.equal(quote.effective, "raw");
  assert.equal(quote.tradable_price, true);
});

test("provider mappings distinguish raw and forward-adjusted prices", () => {
  assert.equal(akshareAdjust(resolvePriceSemantics({ priceSemantics: "raw" })), "");
  assert.equal(akshareAdjust(resolvePriceSemantics({ priceSemantics: "adjusted" })), "qfq");
  assert.equal(baostockAdjustFlag(resolvePriceSemantics({ priceSemantics: "raw" })), "3");
  assert.equal(baostockAdjustFlag(resolvePriceSemantics({ priceSemantics: "adjusted" })), "2");
});

test("total return refuses to masquerade as adjusted prices", () => {
  assert.throws(() => resolvePriceSemantics({ priceSemantics: "total_return" }), /cash-dividend\/corporate-action stream/);
});
