const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  lastCompletedSessionDate,
  read,
  writeMerged,
  coverageDecision
} = require("./daily_bar_cache");

function bar(date, close = 10) {
  return {
    date,
    open: close,
    high: close + 0.4,
    low: close - 0.4,
    close,
    volume: 1000,
    volume_usable: true,
    amount: close * 1000
  };
}

function calendarBars(endDate, count) {
  const bars = [];
  let cursor = endDate;
  while (bars.length < count) {
    bars.push(bar(cursor, 10 + (bars.length % 5) * 0.1));
    const date = new Date(`${cursor}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() - 1);
    cursor = date.toISOString().slice(0, 10);
  }
  return bars.reverse();
}

describe("daily bar cache", () => {
  it("treats the previous weekday as the completed session before the Shanghai close", () => {
    const beforeClose = new Date("2026-11-12T02:00:00Z");
    assert.equal(lastCompletedSessionDate(beforeClose), "2026-11-11");
    const afterClose = new Date("2026-11-12T08:00:00Z");
    assert.equal(lastCompletedSessionDate(afterClose), "2026-11-12");
    const saturday = new Date("2026-11-14T08:00:00Z");
    assert.equal(lastCompletedSessionDate(saturday), "2026-11-13");
  });

  it("reuses a fresh tail and refuses a stale one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gabriella-bars-"));
    const bars = calendarBars("2026-11-11", 130);
    const stored = writeMerged({
      cacheRoot: dir,
      symbol: "600519.SH",
      source: "akshare_sina",
      priceSemantics: "raw",
      bars
    });
    assert.equal(stored.latest_bar_date, "2026-11-11");
    assert.equal(stored.bar_count, 130);

    const now = new Date("2026-11-12T02:00:00Z");
    const hit = coverageDecision(read({
      cacheRoot: dir,
      symbol: "600519.SH",
      source: "akshare_sina",
      priceSemantics: "raw"
    }).bars, { cacheMode: "tail", days: 120, expectedMinRows: 66, now });
    assert.equal(hit.hit, true);
    assert.equal(hit.reason, "tail_cover");

    const stale = coverageDecision(bars.slice(0, -1), { cacheMode: "tail", days: 120, now });
    assert.equal(stale.hit, false);
    assert.equal(stale.reason, "stale");
  });

  it("covers a historical range without requiring the latest session", () => {
    const bars = calendarBars("2024-06-28", 180);
    const hit = coverageDecision(bars, {
      cacheMode: "range",
      startIso: "2024-01-02",
      endIso: "2024-06-28",
      now: new Date("2026-11-12T02:00:00Z")
    });
    assert.equal(hit.hit, true);
    assert.equal(hit.latest_bar_date, "2024-06-28");

    const missingEnd = coverageDecision(bars, {
      cacheMode: "range",
      startIso: "2024-01-02",
      endIso: "2024-12-31",
      now: new Date("2026-11-12T02:00:00Z")
    });
    assert.equal(missingEnd.hit, false);
    assert.equal(missingEnd.reason, "missing_end");
  });

  it("merges by trading date and lets the newer bar replace the same date", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gabriella-bars-"));
    const options = {
      cacheRoot: dir,
      symbol: "000001.SZ",
      source: "tushare",
      priceSemantics: "raw"
    };
    writeMerged({ ...options, bars: [bar("2024-06-03", 10), bar("2024-06-04", 11)] });
    const merged = writeMerged({ ...options, bars: [bar("2024-06-04", 12), bar("2024-06-05", 13)], maxBars: 2 });
    assert.deepEqual(merged.bars.map((row) => [row.date, row.close]), [
      ["2024-06-04", 12],
      ["2024-06-05", 13]
    ]);
  });

  it("treats a corrupt cache file as a miss", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gabriella-bars-"));
    const options = {
      cacheRoot: dir,
      symbol: "600519.SH",
      source: "akshare_sina",
      priceSemantics: "raw"
    };
    const file = path.join(dir, "daily_bar_cache", "600519.SH", "raw", "akshare_sina.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not json");
    assert.equal(read(options), null);
  });
});
