const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const path = require("path");

const config = require("./config.json");
const indexProvider = require("./index_provider");

const savedEnv = {};

function withoutToken() {
  process.env.TUSHARE_TOKEN = "";
  process.env.TUSHARE_TOKEN_FILE = path.join(os.tmpdir(), "ashare-index-provider-absent-token");
}

describe("index_provider", () => {
  before(() => {
    savedEnv.token = process.env.TUSHARE_TOKEN;
    savedEnv.tokenFile = process.env.TUSHARE_TOKEN_FILE;
    savedEnv.runtimeDir = process.env.ASHARE_RUNTIME_DIR;
    process.env.ASHARE_RUNTIME_DIR = path.join(os.tmpdir(), `ashare-index-provider-${process.pid}`);
  });

  after(() => {
    for (const [key, envName] of [
      ["token", "TUSHARE_TOKEN"],
      ["tokenFile", "TUSHARE_TOKEN_FILE"],
      ["runtimeDir", "ASHARE_RUNTIME_DIR"]
    ]) {
      if (savedEnv[key] === undefined) delete process.env[envName];
      else process.env[envName] = savedEnv[key];
    }
    indexProvider.clearIndexCache();
  });

  beforeEach(() => {
    indexProvider.clearIndexCache();
    withoutToken();
  });

  it("covers the five board/cap benchmarks the mapper can assign", () => {
    assert.deepEqual(indexProvider.listIndexSymbols().sort(), [
      "000300.SH",
      "000688.SH",
      "000852.SH",
      "000905.SH",
      "399006.SZ"
    ]);
  });

  it("reports token absence explicitly instead of returning bars", async () => {
    const result = await indexProvider.resolveIndexBarsAsync("000300.SH", 120);
    assert.equal(result.ok, false);
    assert.equal(result.unavailable_reason, "tushare_token_missing");
    assert.deepEqual(result.bars, []);
    assert.equal(result.source, "unavailable");
    assert.equal(result.fallback_policy, "index_only_no_mock_no_stock_proxy");
  });

  it("never substitutes mock bars or a stock proxy when unavailable", async () => {
    const result = await indexProvider.resolveIndexBarsAsync("000300.SH", 120);
    assert.equal(result.bars.length, 0);
    assert.notEqual(result.source, "mock");
    assert.equal(result.symbol, "000300.SH");
    assert.equal(Object.prototype.hasOwnProperty.call(result, "is_mock"), false);
  });

  it("refuses symbols outside the index universe, including the old stock proxy", async () => {
    for (const symbol of ["000001.SZ", "600519.SH", "399001.SZ"]) {
      const result = await indexProvider.resolveIndexBarsAsync(symbol, 120);
      assert.equal(result.ok, false, `${symbol} must not resolve`);
      assert.equal(result.unavailable_reason, "index_not_in_universe");
    }
  });

  it("refuses to run at all when stock proxy fallback is switched on", async () => {
    const original = config.index_data.allow_stock_proxy_fallback;
    config.index_data.allow_stock_proxy_fallback = true;
    try {
      const result = await indexProvider.resolveIndexBarsAsync("000300.SH", 120);
      assert.equal(result.unavailable_reason, "stock_proxy_fallback_not_supported");
    } finally {
      config.index_data.allow_stock_proxy_fallback = original;
    }
  });

  it("batch resolution keys every requested symbol", async () => {
    const batch = await indexProvider.resolveIndexBarsBatchAsync(["000300.SH", "399006.SZ", "000300.SH"], 120);
    assert.equal(batch.size, 2);
    assert.equal(batch.get("399006.SZ").ok, false);
  });

  it("sync and async paths agree on the unavailable reason", async () => {
    const sync = indexProvider.resolveIndexBars("000905.SH", 120);
    const async = await indexProvider.resolveIndexBarsAsync("000905.SH", 120);
    assert.equal(sync.unavailable_reason, async.unavailable_reason);
  });

  it("normalizes index rows into ascending bars with index provenance", () => {
    const bars = indexProvider.normalizeIndexBars(
      [
        { date: "2026-01-05", open: 2, high: 3, low: 1, close: 2.5, volume: 100, amount: 1000 },
        { date: "2026-01-02", open: 1, high: 2, low: 0.5, close: 1.5, volume: 50, amount: 500 }
      ],
      "000300.SH",
      10
    );
    assert.deepEqual(bars.map((b) => b.date), ["2026-01-02", "2026-01-05"]);
    assert.equal(bars[0].is_index, true);
    assert.equal(bars[0].symbol, "000300.SH");
    assert.equal(bars[0].volume_source, "tushare_index_volume_shares");
  });

  it("describeIndex carries the board and cap semantics the mapper relies on", () => {
    assert.equal(indexProvider.describeIndex("399006.SZ").board, "chinext");
    assert.equal(indexProvider.describeIndex("000852.SH").cap, "small");
    assert.equal(indexProvider.describeIndex("000001.SZ"), null);
  });
});
