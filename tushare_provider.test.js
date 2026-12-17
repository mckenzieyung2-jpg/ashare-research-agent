const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  parseResponseBody,
  normalizeDailyRows
} = require("./tushare_provider");

describe("tushare_provider", () => {
  it("maps Tushare fields and items into named rows", () => {
    const result = parseResponseBody({
      code: 0,
      data: {
        fields: ["trade_date", "close"],
        items: [["20260722", 8.6]]
      }
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.rows, [{ trade_date: "20260722", close: 8.6 }]);
  });

  it("converts lots to shares and thousand CNY to CNY", () => {
    const result = normalizeDailyRows(
      [{
        trade_date: "20260722",
        open: 8.5,
        high: 8.7,
        low: 8.4,
        close: 8.6,
        vol: 1234.5,
        amount: 9876.25
      }],
      [],
      "raw"
    );
    assert.equal(result.ok, true);
    assert.equal(result.rows[0].date, "2026-07-22");
    assert.equal(result.rows[0].volume, 123450);
    assert.equal(result.rows[0].amount, 9876250);
    assert.equal(result.rows[0].volume_source, "tushare_volume_shares");
  });

  it("applies forward adjustment using the latest factor in the response", () => {
    const result = normalizeDailyRows(
      [
        { trade_date: "20260722", open: 10, high: 10, low: 10, close: 10, vol: 1, amount: 1 },
        { trade_date: "20260721", open: 10, high: 10, low: 10, close: 10, vol: 1, amount: 1 }
      ],
      [
        { trade_date: "20260722", adj_factor: 2 },
        { trade_date: "20260721", adj_factor: 1 }
      ],
      "adjusted"
    );
    assert.equal(result.ok, true);
    assert.equal(result.rows[0].close, 10);
    assert.equal(result.rows[1].close, 5);
  });

  it("surfaces Tushare API errors without leaking request secrets", () => {
    const result = parseResponseBody({ code: 2002, msg: "permission denied", data: null });
    assert.equal(result.ok, false);
    assert.equal(result.error, "permission denied");
  });

  it("keeps the local token excluded from Git tracking", () => {
    const gitignore = fs.readFileSync(path.join(__dirname, ".gitignore"), "utf8");
    assert.match(gitignore, /\.tushare_token/);
  });
});
