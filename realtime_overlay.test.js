const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const {
  clearQuoteCacheForTests,
  normalizeQuoteToOverlay,
  mergeRealtimeIntoScores,
  resolveCandidateStageWithOverlay,
  applyRealtimeOverlayToScanResults,
  buildUnavailableOverlay
} = require("./realtime_overlay");

function baseRow(overrides = {}) {
  return {
    symbol: "601162.SH",
    name: "天风证券",
    skipped: false,
    final_score: 34,
    early_signal_score: 45,
    chase_risk_score: 20,
    chase_risk_level: "low",
    research_quality_score: 55,
    risk_score: 65,
    data_quality_score: 80,
    liquidity_weight: 1,
    factor_acceptance: { hard_reject: false, soft_reject: false, accepted: true },
    ...overrides
  };
}

describe("realtime_overlay", () => {
  beforeEach(() => {
    clearQuoteCacheForTests();
  });

  it("marks all overlay fields included_in_alpha=false", () => {
    const overlay = normalizeQuoteToOverlay(
      { last: 10.5, prev_close: 10, open: 10.2, high: 10.6, low: 10.1, provider: "tencent" },
      "601162.SH",
      "天风证券",
      Date.now(),
      { stale_after_seconds: 120 }
    );
    assert.equal(overlay.included_in_alpha, false);
    assert.equal(overlay.quote_status, "ok");
    assert.ok(overlay.intraday_return_pct > 0);
  });

  it("quote failure does not throw and marks unavailable", async () => {
    const rows = [baseRow()];
    const meta = await applyRealtimeOverlayToScanResults(rows, {
      realtime_overlay: { enabled: true, quote_top_n: 1, timeout_ms: 100, concurrency: 2 },
      quoteFetcher: async () => {
        throw new Error("network down");
      }
    });
    assert.ok(meta.unavailable >= 1 || meta.quoted === 0);
    assert.equal(rows[0].realtime_overlay.included_in_alpha, false);
    assert.equal(rows[0].realtime_overlay.quote_status, "unavailable");
    assert.ok(Number.isFinite(rows[0].attention_score));
  });

  it("low final_score with realtime surge enters early_watch", () => {
    const row = baseRow({ final_score: 34, early_signal_score: 48, chase_risk_score: 18 });
    const overlay = normalizeQuoteToOverlay(
      { last: 10.3, prev_close: 10, open: 10.05, high: 10.35, low: 10, provider: "tencent" },
      row.symbol,
      row.name,
      Date.now(),
      { stale_after_seconds: 120 }
    );
    mergeRealtimeIntoScores(row, overlay, { regime: "sideways" });
    assert.equal(row.candidate_stage, "early_watch");
    assert.ok(row.early_signal_score > 48);
    assert.notEqual(row.signal, "BUY");
  });

  it("near limit-up marks extended with high chase risk", () => {
    const row = baseRow({ final_score: 72, early_signal_score: 70, chase_risk_score: 40 });
    const overlay = normalizeQuoteToOverlay(
      { last: 10.98, prev_close: 10, open: 10.5, high: 10.99, low: 10.4, provider: "tencent" },
      "600519.SH",
      "茅台",
      Date.now(),
      { stale_after_seconds: 120 }
    );
    mergeRealtimeIntoScores(row, overlay, { regime: "trending_up" });
    assert.equal(row.candidate_stage, "extended");
    assert.ok(row.chase_risk_score >= 70);
    assert.ok(["high", "limit_up_blocked"].includes(row.chase_risk_level));
  });

  it("8 percent realtime surge is treated as overheated extended risk", () => {
    const row = baseRow({ final_score: 86, early_signal_score: 76, chase_risk_score: 44 });
    const overlay = normalizeQuoteToOverlay(
      { last: 10.8, prev_close: 10, open: 10.1, high: 10.85, low: 10, provider: "tencent" },
      row.symbol,
      row.name,
      Date.now(),
      { stale_after_seconds: 120 }
    );
    mergeRealtimeIntoScores(row, overlay, { regime: "sideways" });
    assert.equal(row.chase_risk_level, "high");
    assert.equal(row.candidate_stage, "extended");
    assert.ok(row.realtime_overheat_penalty >= 16);
    assert.ok(row.attention_score < 75);
  });

  it("resolveCandidateStageWithOverlay rejects bad data regardless of quote", () => {
    const row = baseRow({
      factor_acceptance: { hard_reject: true },
      data_quality_score: 40
    });
    assert.equal(
      resolveCandidateStageWithOverlay(row, normalizeQuoteToOverlay(
        { last: 11, prev_close: 10, open: 10.2, provider: "tencent" },
        row.symbol,
        row.name,
        Date.now(),
        { stale_after_seconds: 120 }
      )),
      "rejected"
    );
  });

  it("unavailable overlay keeps historical scan usable", () => {
    const row = baseRow();
    mergeRealtimeIntoScores(row, buildUnavailableOverlay("timeout"), null);
    assert.equal(row.realtime_overlay.quote_status, "unavailable");
    assert.ok(row.final_score === 34);
    assert.ok(Number.isFinite(row.attention_score));
  });
});

describe("realtime_overlay backtest isolation", () => {
  it("backtest module does not import realtime_overlay", () => {
    const bt = require("fs").readFileSync(require("path").join(__dirname, "backtest.js"), "utf8");
    assert.doesNotMatch(bt, /realtime_overlay/);
  });

  it("alpha research runner does not merge quote into factor series", () => {
    const ar = require("fs").readFileSync(
      require("path").join(__dirname, "research/alpha_research_runner.js"),
      "utf8"
    );
    assert.doesNotMatch(ar, /realtime_overlay/);
  });
});
