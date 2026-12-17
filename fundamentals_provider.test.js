const test = require("node:test");
const assert = require("node:assert/strict");
const { compactFundamentalsSnapshot } = require("./fundamentals_provider");
const config = require("./config.json");

test("eastmoney is disabled by default for fundamentals hot path", () => {
  assert.equal(config.alpha_research.fundamentals.allow_eastmoney, false);
  assert.equal(config.alpha_research.fundamentals.prefer_bulk_snapshot, false);
  assert.deepEqual(config.alpha_research.fundamentals.provider_priority.slice(0, 2), ["ths", "sina_financial"]);
});

test("compact fundamentals includes non-eastmoney profitability fields", () => {
  const compact = compactFundamentalsSnapshot({
    skipped: false,
    source: "akshare_ths_financial_abstract",
    fetch_path: "akshare_ths_financial_abstract",
    roe: 12.3,
    revenue_growth: 25.5,
    net_profit_growth: 31.2,
    gross_margin: 40.1,
    net_margin: 9.8
  });
  assert.equal(compact.source, "akshare_ths_financial_abstract");
  assert.equal(compact.gross_margin, 40.1);
  assert.equal(compact.net_margin, 9.8);
});
