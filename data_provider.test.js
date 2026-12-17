const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  resolveAllowMockFallback,
  normalizeRowsAll,
  evaluateBarQuality,
  evaluateIntradayQuality,
  calendarTodayYmd,
  addCalendarDays,
  buildAmountVsVolumeWarning,
  lookupDailyBarCache,
  storeDailyBarCache
} = require("./data_provider");

describe("data_provider hardening", () => {
  it("resolveAllowMockFallback blocks research use cases by default", () => {
    assert.equal(resolveAllowMockFallback({ useCase: "backtest" }), false);
    assert.equal(resolveAllowMockFallback({ useCase: "alpha_research" }), false);
    assert.equal(resolveAllowMockFallback({ useCase: "scan" }), false);
    assert.equal(resolveAllowMockFallback({ useCase: "mtf" }), false);
    assert.equal(resolveAllowMockFallback({ useCase: "dev" }), true);
    assert.equal(resolveAllowMockFallback({ useCase: "backtest", allowMockFallback: true }), true);
  });

  it("normalizeRowsAll keeps amount separate from volume for Tencent-like rows", () => {
    const rows = normalizeRowsAll(
      [
        {
          date: "2024-01-02",
          open: 10,
          high: 11,
          low: 9,
          close: 10.5,
          volume: null,
          amount: 123456789,
          volume_source: "missing",
          amount_source: "tencent_amount"
        }
      ],
      "600519.SH"
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].volume, 0);
    assert.equal(rows[0].amount, 123456789);
    assert.equal(rows[0].volume_source, "missing");
    assert.equal(rows[0].amount_source, "tencent_amount");
    assert.equal(rows[0].volume_usable, false);
    assert.equal(rows[0].liquidity_usable, true);
    assert.equal(rows[0].liquidity_source, "amount_turnover");
  });

  it("evaluateBarQuality flags duplicate dates and high less than low", () => {
    const bars = [
      { date: "2024-01-02", open: 10, high: 9, low: 11, close: 10, volume: 1000, volume_usable: true },
      { date: "2024-01-02", open: 10, high: 11, low: 9, close: 10.2, volume: 1000, volume_usable: true },
      { date: "2024-01-03", open: 10.2, high: 11, low: 9.5, close: 10.8, volume: 1000, volume_usable: true }
    ];
    const q = evaluateBarQuality(bars, { expectedMinRows: 2 });
    assert.ok(q.metrics.duplicate_date_count >= 1);
    assert.ok(q.metrics.high_less_than_low >= 1);
    assert.ok(q.issues.includes("duplicate_dates"));
    assert.ok(q.issues.includes("high_less_than_low"));
  });

  it("evaluateIntradayQuality reports intraday-specific metrics", () => {
    const bars = [
      { datetime: "2024-01-02 10:30:00", open: 1, high: 2, low: 1, close: 1.5, volume: 100 },
      { datetime: "2024-01-02 11:30:00", open: 1.5, high: 2, low: 1.4, close: 1.8, volume: 0 },
      { datetime: "2024-01-03 10:30:00", open: 1.8, high: 2.1, low: 1.7, close: 2, volume: 200 }
    ];
    const q = evaluateIntradayQuality(bars, { expectedMinRows: 2 });
    assert.equal(q.metrics.row_count, 3);
    assert.equal(q.metrics.unique_trading_days, 2);
    assert.ok(Object.prototype.hasOwnProperty.call(q.metrics, "bars_per_day_distribution"));
    assert.ok(q.metrics.zero_volume_ratio > 0);
  });

  it("calendarTodayYmd uses local calendar semantics", () => {
    const local = calendarTodayYmd();
    assert.match(local, /^\d{4}-\d{2}-\d{2}$/);
    const shifted = addCalendarDays(local, -1);
    assert.match(shifted, /^\d{4}-\d{2}-\d{2}$/);
    assert.notEqual(shifted, local);
  });

  it("buildAmountVsVolumeWarning null when amount liquidity is usable", () => {
    const bars = [
      { volume_usable: false, liquidity_usable: true, amount: 1 },
      { volume_usable: false, liquidity_usable: true, amount: 2 }
    ];
    const w = buildAmountVsVolumeWarning(bars, "akshare_tencent");
    assert.equal(w, null);
  });

  it("stores acceptable daily bars and serves the next tail read without a provider call", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gabriella-provider-cache-"));
    const end = calendarTodayYmd();
    const bars = [];
    let cursor = end;
    for (let i = 0; i < 90; i += 1) {
      bars.push({
        date: cursor,
        open: 10,
        high: 10.5,
        low: 9.6,
        close: 10.2,
        volume: 1000,
        volume_usable: true,
        amount: 20000
      });
      cursor = addCalendarDays(cursor, -1);
    }
    bars.reverse();
    const now = new Date(`${end}T08:00:00Z`);
    const quality = evaluateBarQuality(bars, { expectedMinRows: 44 });
    assert.equal(quality.acceptable, true);
    const ctx = {
      cacheMode: "tail",
      days: 80,
      expectedMinRows: 44,
      startIso: bars[0].date,
      endIso: end,
      priceSemantics: { effective: "raw" }
    };
    const options = { dailyBarCacheDir: dir, now, useCase: "dev" };
    const stored = storeDailyBarCache("600519.SH", options, ctx, {
      source: "akshare_sina",
      bars,
      is_mock: false,
      quality,
      price_semantics: { effective: "raw" }
    });
    assert.equal(stored.daily_bar_cache.stored, true);
    const rejected = storeDailyBarCache("600519.SH", options, ctx, {
      source: "mock",
      bars,
      is_mock: true,
      quality,
      price_semantics: { effective: "raw" }
    });
    assert.equal(rejected.daily_bar_cache, undefined);

    const hit = lookupDailyBarCache("600519.SH", options, ctx);
    assert.equal(hit.daily_bar_cache.hit, true);
    assert.equal(hit.selected_source_reason, "daily_bar_cache");
    assert.equal(hit.bars.length, 80);
    assert.equal(hit.bars[hit.bars.length - 1].date, end);
    assert.equal(hit.is_mock, false);
  });
});
