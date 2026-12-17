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
  const msPath = require.resolve("./market_scanner");
  const funnelPath = require.resolve("./scanner_pool_funnel");
  delete require.cache[msPath];
  delete require.cache[funnelPath];
  return require("./market_scanner");
}

describe("scanner depth and funnel CLI options", () => {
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

  it("runMarketScan honors depth=balanced over fast_scan config", async () => {
    const marketScanner = reloadModules();
    const result = await marketScanner.runMarketScan({
      topN: 1,
      maxSymbols: 1,
      depth: "balanced",
      pool: [{ symbol: "600519.SH", name: "茅台" }],
      write: false
    });
    assert.equal(result.universe_meta.scanner_depth, "balanced");
    assert.equal(result.universe_meta.scan_performance.fast_scan_config, true);
    const row = (result.results || []).find((r) => r.symbol === "600519.SH");
    if (row && !row.skipped) {
      assert.equal(row.scanner_depth, "balanced");
    }
  });

  it("resolveEffectiveFastScan respects an explicit balanced depth", () => {
    const marketScanner = reloadModules();
    const depthCfg = marketScanner.resolveScanDepth({ depth: "balanced" });
    assert.equal(
      marketScanner.resolveEffectiveFastScan({ depth: "balanced" }, depthCfg, { fast_scan: true }),
      false
    );
  });
});
