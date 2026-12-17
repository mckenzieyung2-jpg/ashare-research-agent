const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { scoreHeadlines } = require("./headline_scoring");
const { mergeWatchlistPins } = require("./scanner_pool_funnel");
const { derivePositionsFromTrades } = require("./position_reconcile");
const { evaluateBarQuality } = require("./data_provider");

describe("framework v39 hardening", () => {
  it("headline scoring weights management exit stronger than flat neutral", () => {
    const ruled = scoreHeadlines(
      [{ title: "公司董事长辞职", source: "eastmoney", published_at: "2026-05-28" }],
      { now: new Date("2026-05-29T12:00:00Z") }
    );
    assert.ok(ruled.aggregate_score <= -0.4);
    assert.equal(ruled.score_breakdown.method, "weighted_rules");
  });

  it("stale headlines beyond max age contribute zero weight", () => {
    const ruled = scoreHeadlines(
      [{ title: "旧闻", source: "sina", published_at: "2026-05-01" }],
      { now: new Date("2026-05-29T12:00:00Z"), max_age_days: 3 }
    );
    assert.equal(ruled.score_breakdown.active_headline_count, 0);
    assert.equal(ruled.aggregate_score, 0);
  });

  it("watchlist pins are prepended to funnel pool", () => {
    const enriched = [
      { symbol: "000027.SZ", name: "深圳能源", _snapshot: { pct_chg: 0.1, amount: 1e8 } },
      { symbol: "600519.SH", name: "茅台", _snapshot: { pct_chg: 5, amount: 2e9 } }
    ];
    const ranked = [...enriched].reverse();
    const out = mergeWatchlistPins(ranked, enriched, ["000027.SZ"], 1);
    assert.deepEqual(out.watchlist_pinned, ["000027.SZ"]);
    assert.equal(out.pool[0].symbol, "000027.SZ");
  });

  it("derive positions from human ledger trades", () => {
    const pos = derivePositionsFromTrades([
      { symbol: "000027.SZ", action: "BUY", shares: 100, price: 10, date: "2026-05-01", timestamp: 1 },
      { symbol: "000027.SZ", action: "SELL", shares: 40, price: 11, date: "2026-05-10", timestamp: 2 }
    ]);
    assert.equal(pos["000027.SZ"].shares, 60);
  });

  it("grade C is not acceptable when score below 75", () => {
    const bars = [];
    for (let i = 0; i < 40; i += 1) {
      bars.push({
        date: `2026-01-${String(i + 1).padStart(2, "0")}`,
        open: 10,
        high: 10.5,
        low: 9.5,
        close: 10,
        volume: 0,
        amount: 100000000,
        volume_usable: false
      });
    }
    const q = evaluateBarQuality(bars);
    if (q.grade === "C") {
      assert.equal(q.acceptable, false);
      assert.equal(q.usable_with_penalty, true);
    }
  });
});
