const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  isStName,
  passesPoolEntryFilter,
  passesListingFilter,
  computeListedTradingDays,
  resolveScanFetchDays
} = require("./scanner_filter_rules");

describe("scanner_filter_rules", () => {
  it("detects ST names", () => {
    assert.equal(isStName("*ST测试"), true);
    assert.equal(isStName("平安银行"), false);
  });

  it("filters ST and delist risk at pool entry", () => {
    assert.equal(passesPoolEntryFilter({ name: "*ST foo", symbol: "000001.SZ" }).pass, false);
    assert.equal(passesPoolEntryFilter({ name: "平安银行", symbol: "000001.SZ" }).pass, true);
  });

  it("passes listing filter when bar history is sufficient", () => {
    const bars = Array.from({ length: 260 }, (_, i) => ({ close: 10, volume: 1000, date: `2025-01-${String(i + 1).padStart(2, "0")}` }));
    const out = passesListingFilter({ symbol: "000001.SZ", ipo_date: "2010-01-01" }, bars, { min_listed_days: 250 });
    assert.equal(out.pass, true);
    assert.ok(out.listed_trading_days >= 250);
  });

  it("resolveScanFetchDays expands when min_listed_days is high", () => {
    const days = resolveScanFetchDays(120);
    assert.ok(days >= 120);
    assert.equal(computeListedTradingDays([], "2020-01-01") > 0, true);
  });
});
