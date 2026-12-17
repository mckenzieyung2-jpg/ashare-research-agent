const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  classifyTechStock,
  resolveTechMode,
  resolveEffectiveMinAtrPct,
  resolveEffectiveMinCap,
  isTechStock
} = require("./tech_classifier");
const { shouldExcludeTechName } = require("./scanner_filter_rules");
const { applyElasticityFilters } = require("./scanner_pool_funnel");
const { scoreRisk, scoreSentiment } = require("./market_scanner");
const { deriveTechRatios, modeScoreValue, scoreTechValuationComponent } = require("./scanner_modes");
const { getTechSentimentExtras, resetSentimentAdapterCache } = require("./sentiment_adapter");

describe("tech_classifier", () => {
  it("classifies semiconductor names", () => {
    const info = classifyTechStock({ name: "北方华创", symbol: "002371.SZ" });
    assert.equal(info.is_tech, true);
    assert.equal(info.tech_category, "semiconductor");
  });

  it("classifies new energy lithium names", () => {
    const info = classifyTechStock({ name: "亿纬锂能", symbol: "300014.SZ" });
    assert.equal(info.is_tech, true);
    assert.equal(info.tech_category, "new_energy");
  });

  it("falls back to broad tech keyword match", () => {
    const info = classifyTechStock({ name: "某某科技", symbol: "600000.SH" });
    assert.equal(info.is_tech, true);
    assert.equal(info.tech_category, "hardware");
  });

  it("resolveEffectiveMinAtrPct uses tech threshold", () => {
    const techItem = { name: "北方华创", symbol: "002371.SZ" };
    const bankItem = { name: "工商银行", symbol: "601398.SH" };
    assert.equal(resolveEffectiveMinAtrPct(techItem), 0.015);
    assert.equal(resolveEffectiveMinAtrPct(bankItem), 0.008);
  });

  it("resolveEffectiveMinCap lowers floor for tech", () => {
    const techItem = { name: "紫光国微", symbol: "002049.SZ" };
    assert.equal(resolveEffectiveMinCap(techItem, 2_000_000_000), 1_000_000_000);
    assert.equal(resolveEffectiveMinCap({ name: "工商银行" }, 2_000_000_000), 2_000_000_000);
  });

  it("shouldExcludeTechName respects exclude_tech_names=false", () => {
    assert.equal(shouldExcludeTechName({ name: "科大讯飞" }, { exclude_tech_names: false }), false);
  });
});

describe("tech funnel elasticity", () => {
  it("allows 1.5B tech cap through 2B global floor", () => {
    const cfg = { maxMarketCap: 500e9, minMarketCap: 2e9, minTurnoverPct: 0.1 };
    const enriched = [
      {
        symbol: "002371.SZ",
        name: "北方华创",
        _snapshot: { float_market_cap: 1.5e9, turnover: 1.2 }
      },
      {
        symbol: "601398.SH",
        name: "工商银行",
        _snapshot: { float_market_cap: 1.5e9, turnover: 1.2 }
      }
    ];
    const result = applyElasticityFilters(enriched, cfg, true);
    assert.equal(result.pool.length, 1);
    assert.equal(result.pool[0].symbol, "002371.SZ");
    assert.equal(result.skipped.micro_cap, 1);
  });
});

describe("tech scoring adjustments", () => {
  it("scoreRisk halves volatility penalty for tech stocks", () => {
    const item = { symbol: "600584.SH", name: "长电科技" };
    const indicators = { close: 10, turnover: 20000000, volatility: 0.051 };
    const bars = [{ volume: 1000 }];
    const risk = scoreRisk(item, indicators, bars, { filterRules: { exclude_tech_names: false } });
    assert.ok(risk.score >= 85, `expected reduced penalty, got ${risk.score}`);
    assert.ok(risk.reasons.includes("volatility elevated"));
  });

  it("scoreSentiment applies sentiment_boost for tech", () => {
    const item = { name: "北方华创", symbol: "002371.SZ" };
    const indicators = { volume_ratio: 2, recent_return_5d: 0.04, volatility: 0.02 };
    const base = scoreSentiment(indicators, { name: "工商银行" });
    const tech = scoreSentiment(indicators, item, { sentiment_bonus: 10 });
    assert.ok(tech.score > base.score);
    assert.ok(tech.score <= 100);
  });

  it("deriveTechRatios computes PS and PEG", () => {
    const ratios = deriveTechRatios({
      total_market_cap: 100e9,
      revenue_ttm: 10e9,
      pe: 30,
      revenue_growth: 0.2
    });
    assert.equal(ratios.ps_ratio, 10);
    assert.equal(ratios.peg_ratio, 1.5);
  });

  it("scoreTechValuationComponent rewards low PS/PEG", () => {
    const result = scoreTechValuationComponent({ ps_ratio: 6, peg_ratio: 0.8, pe: 25 });
    assert.ok(result.score > 50);
  });

  it("modeScoreValue tech branch uses tech weights", () => {
    const result = modeScoreValue(
      {
        pe: 40,
        pb: 5,
        roe: 12,
        revenue_growth: 0.25,
        net_profit_growth: 0.2,
        operating_cashflow_quality: 0.9,
        ps_ratio: 7,
        peg_ratio: 0.9
      },
      { isTech: true }
    );
    assert.ok(result.value_score_components.tech_valuation_score != null);
    assert.ok(result.value_score_components.mode_reason.startsWith("tech_value_multifactor"));
  });
});

describe("sentiment_adapter", () => {
  it("skips non-tech symbols without network", () => {
    resetSentimentAdapterCache();
    const extras = getTechSentimentExtras("601398.SH", {
      item: { name: "工商银行", symbol: "601398.SH" },
      skip_etf: true,
      skip_lhb: true
    });
    assert.equal(extras.skipped, true);
    assert.equal(extras.sentiment_bonus, 0);
  });

  it("returns structured extras for tech with skipped network", () => {
    resetSentimentAdapterCache();
    const extras = getTechSentimentExtras("002371.SZ", {
      item: { name: "北方华创", symbol: "002371.SZ" },
      skip_etf: true,
      skip_lhb: true
    });
    assert.notEqual(extras.skipped, true);
    assert.equal(extras.tech_category, "semiconductor");
    assert.equal(extras.sentiment_bonus, 0);
  });
});

describe("resolveTechMode defaults", () => {
  it("enabled by default in config", () => {
    const mode = resolveTechMode();
    assert.equal(mode.enabled, true);
    assert.equal(mode.sentiment_boost, 1.5);
    assert.equal(isTechStock({ name: "北方华创" }), true);
  });
});
