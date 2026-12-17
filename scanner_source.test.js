const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const cp = require("child_process");

function makeMockDailyRows(count = 90) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const day = String((i % 28) + 1).padStart(2, "0");
    const month = String(Math.floor(i / 28) + 1).padStart(2, "0");
    rows.push({
      date: `2024-${month}-${day}`,
      open: 10 + i * 0.01,
      high: 11 + i * 0.01,
      low: 9 + i * 0.01,
      close: 10.5 + i * 0.01,
      volume: 1000000 + i * 1000,
      amount: 10000000 + i
    });
  }
  return rows;
}

function installMockPython() {
  const payload = JSON.stringify({ ok: true, rows: makeMockDailyRows() });
  cp.spawn = function mockSpawn() {
    const { EventEmitter } = require("events");
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => {
      child.stdout.emit("data", Buffer.from(payload));
      child.emit("close", 0);
    });
    return child;
  };
  cp.execFileSync = function mockExecFileSync() {
    return payload;
  };
}

function reloadModules() {
  const dpPath = require.resolve("./data_provider");
  const msPath = require.resolve("./market_scanner");
  delete require.cache[dpPath];
  delete require.cache[msPath];
  return {
    dataProvider: require("./data_provider"),
    marketScanner: require("./market_scanner")
  };
}

describe("scanner source chain", () => {
  let originalSpawn;
  let originalExecFileSync;

  before(() => {
    originalSpawn = cp.spawn;
    originalExecFileSync = cp.execFileSync;
    installMockPython();
  });

  after(() => {
    cp.spawn = originalSpawn;
    cp.execFileSync = originalExecFileSync;
  });

  it("getSourcePriority forces akshare_sina when options.source=sina", () => {
    const { dataProvider } = reloadModules();
    assert.deepEqual(dataProvider.getSourcePriority("daily", { source: "sina" }), ["akshare_sina"]);
  });

  it("scan_top with source=sina sets data_provider.received_source to sina", async () => {
    const { dataProvider, marketScanner } = reloadModules();
    dataProvider.resetReceivedSource();

    await marketScanner.runMarketScan({
      topN: 1,
      maxSymbols: 1,
      source: "sina",
      pool: [{ symbol: "600519.SH", name: "茅台" }],
      write: false
    });

    assert.equal(dataProvider.received_source, "sina");
  });

  it("bulk snapshot prefers akshare sina spot when source=sina (not eastmoney)", () => {
    delete require.cache[require.resolve("./scanner_pool_funnel")];
    const funnel = require("./scanner_pool_funnel");
    assert.equal(funnel.resolvePreferredBulkSource({ source: "sina" }), "sina");
    const attempts = funnel.buildBulkSnapshotAttempts("sina");
    assert.ok(attempts.length >= 1);
    assert.equal(attempts[0].label, "akshare_stock_zh_a_spot_sina");
    assert.ok(!attempts.some((a) => a.label === "eastmoney_push2delay_clist"));
  });

  it("bulk snapshot tencent funnel uses sina spot not push2delay", () => {
    delete require.cache[require.resolve("./scanner_pool_funnel")];
    const funnel = require("./scanner_pool_funnel");
    const attempts = funnel.buildBulkSnapshotAttempts("tencent");
    assert.equal(attempts[0].label, "akshare_stock_zh_a_spot_sina_funnel_for_tencent");
    assert.ok(!attempts.some((a) => a.label === "eastmoney_push2delay_clist"));
  });

  it("bulk snapshot eastmoney tries akshare em spot before push2delay", () => {
    delete require.cache[require.resolve("./scanner_pool_funnel")];
    const funnel = require("./scanner_pool_funnel");
    const attempts = funnel.buildBulkSnapshotAttempts("eastmoney");
    assert.equal(attempts[0].label, "akshare_stock_zh_a_spot_em");
    assert.equal(attempts[1].label, "eastmoney_push2delay_clist");
  });

  it("research scan daily priority follows the local policy and keeps mock last resort", () => {
    const { dataProvider } = reloadModules();
    const chain = dataProvider.getSourcePriority("daily", { useCase: "scan" });
    // 本机策略（2026-09-17 只读对比确认 akshare_sina 与 tushare 日线等价，偏差 0.0000%）：
    // 不从 tushare 打头，避免 token 依赖。config.example.json 的 tushare-first 是通用模板，
    // 本机 config.json 有意偏离，故此处只断言本机真实链路。
    // “禁止静默使用 mock” 由 data_provider 的 RESEARCH_USE_CASES_NO_MOCK / resolveAllowMockFallback
    // 在运行时保证（见 data_provider.test.js），这里只校验 mock 绝不排在真实源之前。
    assert.equal(chain[0], "akshare_sina");
    assert.ok(chain.includes("baostock"), `expected baostock fallback in ${JSON.stringify(chain)}`);
    const mockIndex = chain.findIndex((s) => String(s).startsWith("mock"));
    assert.ok(
      mockIndex === -1 || mockIndex === chain.length - 1,
      `mock must be a last resort, got ${JSON.stringify(chain)}`
    );
  });

  it("getSourcePriority can force Tushare explicitly", () => {
    const { dataProvider } = reloadModules();
    assert.deepEqual(dataProvider.getSourcePriority("daily", { source: "tushare" }), ["tushare"]);
  });

  it("mtf hourly priority starts from a real 60m source and keeps mock last resort", () => {
    const { dataProvider } = reloadModules();
    const chain = dataProvider.getSourcePriority("hourly", { useCase: "mtf" });
    assert.equal(chain[0], "akshare_sina_60m");
    const mockIndex = chain.findIndex((s) => String(s).startsWith("mock"));
    assert.ok(
      mockIndex === -1 || mockIndex === chain.length - 1,
      `mock must be a last resort, got ${JSON.stringify(chain)}`
    );
  });
});
