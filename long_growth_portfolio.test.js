const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildCandidate,
  computeExpectedCagr,
  scoreGrowthQuality,
  scoreValuationDiscipline
} = require("./long_growth_portfolio");

function baseRow(patch = {}) {
  return {
    symbol: "600522.SH",
    name: "中天科技",
    tech_category: "communication_equipment",
    final_score: 68,
    trend_score: 70,
    chase_risk_score: 25,
    realtime_overlay: { included_in_alpha: false },
    indicators: {
      close: 20,
      ema20: 19.5,
      volume_ratio: 1.5
    },
    ...patch
  };
}

function strongFundamentals(patch = {}) {
  return {
    skipped: false,
    industry: "通信设备",
    pe: 32,
    pb: 3.2,
    roe: 15,
    revenue_growth: 28,
    net_profit_growth: 35,
    operating_cashflow_quality: 1.1,
    net_profit: 1000000000,
    total_market_cap: 120000000000,
    ...patch
  };
}

test("scores growth quality from revenue and profit growth evidence", () => {
  const score = scoreGrowthQuality(strongFundamentals());
  assert.ok(score.score >= 80);
  assert.deepEqual(score.gaps, []);
  assert.ok(score.evidence.some((line) => line.includes("营收同比")));
});

test("high valuation weakens valuation discipline", () => {
  const score = scoreValuationDiscipline(strongFundamentals({ pe: 120, pb: 12 }));
  assert.ok(score.score < 35);
  assert.ok(score.evidence.some((line) => line.includes("PE")));
});

test("strong technology leader can become core with bounded weights", () => {
  const candidate = buildCandidate(baseRow(), strongFundamentals(), {
    "通信设备": [
      { symbol: "600522.SH", cap: 120000000000 },
      { symbol: "600498.SH", cap: 80000000000 },
      { symbol: "000063.SZ", cap: 50000000000 }
    ]
  });
  assert.equal(candidate.bucket, "core");
  assert.equal(candidate.suggested_initial_weight, 0.08);
  assert.equal(candidate.max_weight, 0.15);
  assert.equal(candidate.source_scan.realtime_overlay_included_in_alpha, false);
});

test("expensive growth cannot enter core automatically", () => {
  const candidate = buildCandidate(
    baseRow(),
    strongFundamentals({ pe: 130, pb: 13 }),
    {
      "通信设备": [
        { symbol: "600522.SH", cap: 120000000000 },
        { symbol: "600498.SH", cap: 80000000000 },
        { symbol: "000063.SZ", cap: 50000000000 }
      ]
    }
  );
  assert.notEqual(candidate.bucket, "core");
  assert.ok(["satellite", "watchlist"].includes(candidate.bucket));
});

test("theme-only stock without earnings support is rejected or watchlisted with gaps", () => {
  const candidate = buildCandidate(
    baseRow({ name: "概念科技", tech_category: "ai" }),
    strongFundamentals({
      pe: null,
      pb: null,
      roe: null,
      revenue_growth: null,
      net_profit_growth: -35,
      operating_cashflow_quality: null,
      total_market_cap: 5000000000
    }),
    {}
  );
  assert.ok(["reject", "watchlist"].includes(candidate.bucket));
  assert.ok(candidate.evidence_gaps.length >= 4);
  assert.notEqual(candidate.bucket, "core");
});

test("high chase risk lowers entry timing but not long growth score inputs", () => {
  const calm = buildCandidate(baseRow({ chase_risk_score: 15 }), strongFundamentals(), {});
  const hot = buildCandidate(baseRow({ chase_risk_score: 90 }), strongFundamentals(), {});
  assert.equal(calm.long_growth_score, hot.long_growth_score);
  assert.ok(hot.entry_timing_score < calm.entry_timing_score);
});

test("candidate includes expected CAGR, two-year profit forecast, and kill conditions", () => {
  const candidate = buildCandidate(baseRow(), strongFundamentals(), {
    "通信设备": [
      { symbol: "600522.SH", cap: 120000000000 },
      { symbol: "600498.SH", cap: 80000000000 },
      { symbol: "000063.SZ", cap: 50000000000 }
    ]
  });
  assert.ok(candidate.expected_cagr > 0);
  assert.ok(candidate.expected_cagr_pct > 0);
  assert.ok(candidate.profit_forecast_2y > candidate.profit_base);
  assert.equal(candidate.profit_forecast_confidence, "high");
  assert.ok(candidate.kill_conditions.length >= 5);
  assert.ok(candidate.kill_conditions.some((line) => line.includes("连续两个季度")));
});

test("profit forecast does not fabricate a base when profit fields are missing", () => {
  const forecast = computeExpectedCagr(
    strongFundamentals({ net_profit: null, revenue_ttm: null, revenue: null, net_margin: null }),
    {
      business_logic_score: 70,
      earnings_support_score: 70
    }
  );
  assert.ok(forecast.expected_cagr > 0);
  assert.equal(forecast.profit_base, null);
  assert.equal(forecast.profit_forecast_2y, null);
  assert.equal(forecast.profit_forecast_confidence, "low");
  assert.ok(forecast.forecast_gaps.includes("profit_base"));
});
