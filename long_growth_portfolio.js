const { runMarketScan, SCANNER_BANNER, SCANNER_ADVICE } = require("./market_scanner");
const { fetchFundamentalsWithFallback, compactFundamentalsSnapshot } = require("./fundamentals_provider");
const { resolveSymbolData } = require("./data_provider");
const { computeIndicators } = require("./scanner_indicators");
const { isTechStock, classifyTechStock } = require("./tech_classifier");
const config = require("./config.json");

const DEFAULT_HOLDING_PERIOD = "6m_2y";
const DEFAULT_THEME = "tech_growth";
const PORTFOLIO_TARGETS = {
  core_weight_target: 0.5,
  satellite_weight_target: 0.3,
  cash_or_watch_weight: 0.2
};

const TECH_INDUSTRY_KEYWORDS = [
  "半导体",
  "芯片",
  "集成电路",
  "电子",
  "通信",
  "光模块",
  "算力",
  "软件",
  "信息技术",
  "人工智能",
  "机器人",
  "自动化",
  "新能源",
  "电力设备",
  "高端制造",
  "消费电子",
  "军工",
  "航空",
  "计算机"
];

function clamp(v, lo = 0, hi = 100) {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function round(v, digits = 2) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(digits));
}

function num(v, fallback = null) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function normalizePct(v) {
  const n = num(v);
  if (n == null) return null;
  if (Math.abs(n) > 1 && Math.abs(n) <= 300) return n / 100;
  return n;
}

function normalizeSymbol(raw) {
  const value = String(raw || "").toUpperCase().trim().replace(/\s/g, "");
  if (/^\d{6}\.(SH|SZ)$/.test(value)) return value;
  if (/^\d{6}$/.test(value)) {
    return value.startsWith("6") ? `${value}.SH` : `${value}.SZ`;
  }
  throw new Error(`Invalid A-share symbol: ${raw}`);
}

function uniqueRows(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    if (!row || !row.symbol) continue;
    const symbol = normalizeSymbol(row.symbol);
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    out.push({ ...row, symbol });
  }
  return out;
}

function isTechGrowthCandidate(row, fundamentals) {
  if (row?.tech_category || row?.tech_mode_applied || isTechStock(row || {}, config.scanner?.tech_mode || {})) {
    return true;
  }
  const industry = String(fundamentals?.industry || row?.industry || row?.sector || "");
  const name = String(row?.name || "");
  return TECH_INDUSTRY_KEYWORDS.some((kw) => industry.includes(kw) || name.includes(kw));
}

function scoreGrowthQuality(fundamentals) {
  const evidence = [];
  const gaps = [];
  const rev = normalizePct(fundamentals.revenue_growth);
  const profit = normalizePct(fundamentals.net_profit_growth);
  let score = 45;
  if (rev == null) gaps.push("revenue_growth");
  else {
    if (rev >= 0.3) score += 28;
    else if (rev >= 0.15) score += 20;
    else if (rev >= 0.05) score += 10;
    else if (rev < 0) score -= 18;
    evidence.push(`营收同比${round(rev * 100, 1)}%`);
  }
  if (profit == null) gaps.push("net_profit_growth");
  else {
    if (profit >= 0.3) score += 25;
    else if (profit >= 0.15) score += 18;
    else if (profit >= 0.05) score += 8;
    else if (profit < 0) score -= 24;
    evidence.push(`净利润同比${round(profit * 100, 1)}%`);
  }
  return { score: round(clamp(score)), evidence, gaps };
}

function scoreEarningsSupport(fundamentals) {
  const evidence = [];
  const gaps = [];
  const roeRaw = num(fundamentals.roe);
  const roe = roeRaw != null && Math.abs(roeRaw) > 1 ? roeRaw / 100 : roeRaw;
  const ocf = num(fundamentals.operating_cashflow_quality);
  let score = 45;
  if (roe == null) gaps.push("roe");
  else {
    if (roe >= 0.18) score += 28;
    else if (roe >= 0.12) score += 20;
    else if (roe >= 0.08) score += 10;
    else if (roe < 0.04) score -= 18;
    evidence.push(`ROE约${round(roe * 100, 1)}%`);
  }
  if (ocf == null) gaps.push("operating_cashflow_quality");
  else {
    if (ocf >= 1.2) score += 18;
    else if (ocf >= 0.8) score += 10;
    else if (ocf < 0.4) score -= 16;
    evidence.push(`经营现金流质量${round(ocf, 2)}`);
  }
  return { score: round(clamp(score)), evidence, gaps };
}

function scoreValuationDiscipline(fundamentals) {
  const evidence = [];
  const gaps = [];
  const pe = num(fundamentals.pe);
  const pb = num(fundamentals.pb);
  const cap = num(fundamentals.total_market_cap ?? fundamentals.float_market_cap);
  let score = 50;
  if (pe == null || pe <= 0) gaps.push("pe");
  else {
    if (pe <= 25) score += 22;
    else if (pe <= 45) score += 10;
    else if (pe >= 90) score -= 28;
    else if (pe >= 65) score -= 18;
    evidence.push(`PE约${round(pe, 1)}`);
  }
  if (pb == null || pb <= 0) gaps.push("pb");
  else {
    if (pb <= 3) score += 14;
    else if (pb <= 6) score += 4;
    else if (pb >= 10) score -= 18;
    evidence.push(`PB约${round(pb, 1)}`);
  }
  if (cap != null && cap > 0) evidence.push(`总市值约${round(cap / 100000000, 1)}亿`);
  return { score: round(clamp(score)), evidence, gaps };
}

function scoreIndustryLeadership(row, fundamentals, peerContext = {}) {
  const evidence = [];
  const gaps = [];
  const cap = num(fundamentals.total_market_cap ?? fundamentals.float_market_cap ?? row.total_market_cap);
  const industry = fundamentals.industry || row.industry || row.sector || "unknown";
  let score = 45;
  if (isTechGrowthCandidate(row, fundamentals)) {
    score += 12;
    evidence.push("符合科技成长/高端制造主题");
  } else {
    gaps.push("tech_growth_classification");
    score -= 12;
  }
  if (cap == null || cap <= 0) gaps.push("market_cap");
  else if (cap >= 100000000000) {
    score += 25;
    evidence.push("百亿以上市值，具备龙头/准龙头代理特征");
  } else if (cap >= 30000000000) {
    score += 16;
    evidence.push("中大型市值，具备细分龙头候选特征");
  } else if (cap < 8000000000) {
    score -= 10;
    evidence.push("市值偏小，更偏卫星弹性而非核心龙头");
  }
  const peer = peerContext[industry] || [];
  if (peer.length >= 3 && cap != null) {
    const rank = [...peer].sort((a, b) => b.cap - a.cap).findIndex((p) => p.symbol === row.symbol) + 1;
    if (rank > 0) {
      if (rank <= 2) score += 16;
      else if (rank <= 5) score += 8;
      evidence.push(`行业市值代理排名第${rank}/${peer.length}`);
    }
  } else {
    gaps.push("industry_peer_rank");
  }
  return { score: round(clamp(score)), evidence, gaps };
}

function scoreBusinessLogic(row, fundamentals, partials) {
  const evidence = [];
  const gaps = [];
  let score = 45;
  const industry = fundamentals.industry || row.industry || row.sector || "未知行业";
  if (isTechGrowthCandidate(row, fundamentals)) {
    score += 18;
    evidence.push(`处于${industry}，符合科技成长组合主题`);
  } else {
    score -= 12;
    gaps.push("theme_fit");
  }
  if ((partials.growth?.score || 0) >= 65) {
    score += 16;
    evidence.push("增长端已有财务数据支撑");
  } else {
    gaps.push("growth_financial_confirmation");
  }
  if ((partials.earnings?.score || 0) >= 60) {
    score += 12;
    evidence.push("盈利质量具备初步支撑");
  } else {
    gaps.push("earnings_quality_confirmation");
  }
  if ((partials.valuation?.score || 0) < 35) {
    score -= 14;
    evidence.push("估值纪律偏弱，需要更高业绩兑现抵消");
  }
  return { score: round(clamp(score)), evidence, gaps };
}

function inferProfitBase(fundamentals) {
  const direct = num(
    fundamentals.net_profit_ttm ??
      fundamentals.net_profit ??
      fundamentals.parent_net_profit ??
      fundamentals.net_income
  );
  if (direct != null && direct > 0) return direct;
  const revenue = num(fundamentals.revenue_ttm ?? fundamentals.revenue ?? fundamentals.operating_revenue);
  const marginRaw = num(fundamentals.net_margin);
  const margin = marginRaw != null && Math.abs(marginRaw) > 1 ? marginRaw / 100 : marginRaw;
  if (revenue != null && revenue > 0 && margin != null && margin > 0) return revenue * margin;
  return null;
}

function computeExpectedCagr(fundamentals, scores) {
  const rev = normalizePct(fundamentals.revenue_growth);
  const profit = normalizePct(fundamentals.net_profit_growth);
  const roeRaw = num(fundamentals.roe);
  const roe = roeRaw != null && Math.abs(roeRaw) > 1 ? roeRaw / 100 : roeRaw;
  const ocf = num(fundamentals.operating_cashflow_quality);
  const pe = num(fundamentals.pe);
  const inputs = [];
  if (profit != null) inputs.push(profit);
  if (rev != null) inputs.push(rev * 0.65);
  if (roe != null) inputs.push(roe * 0.75);

  let cagr = inputs.length ? inputs.reduce((sum, v) => sum + v, 0) / inputs.length : null;
  const adjustments = [];
  const gaps = [];
  if (profit == null) gaps.push("net_profit_growth");
  if (rev == null) gaps.push("revenue_growth");
  if (roe == null) gaps.push("roe");
  if (ocf == null) gaps.push("operating_cashflow_quality");

  if (cagr != null) {
    if (ocf != null && ocf < 0.5) {
      cagr -= 0.04;
      adjustments.push("经营现金流质量偏弱，下调利润复合增速假设");
    } else if (ocf != null && ocf >= 1.1) {
      cagr += 0.02;
      adjustments.push("现金流对利润支撑较好，小幅上调可持续性");
    }
    if (pe != null && pe >= 90) {
      cagr -= 0.03;
      adjustments.push("高估值要求更高兑现度，保守下调预期");
    }
    if (scores.business_logic_score >= 70 && scores.earnings_support_score >= 65) {
      cagr += 0.015;
      adjustments.push("商业逻辑与盈利质量共同验证，略提高长期假设");
    }
    cagr = clamp(cagr, -0.25, 0.45);
  }

  const profitBase = inferProfitBase(fundamentals);
  if (profitBase == null) gaps.push("profit_base");
  const profit2y = cagr != null && profitBase != null ? profitBase * Math.pow(1 + cagr, 2) : null;
  const confidence = profitBase == null ? "low" : gaps.length <= 1 ? "high" : gaps.length <= 3 ? "medium" : "low";
  return {
    expected_cagr: cagr == null ? null : round(cagr, 4),
    expected_cagr_pct: cagr == null ? null : round(cagr * 100, 1),
    profit_forecast_2y: profit2y == null ? null : round(profit2y, 2),
    profit_base: profitBase == null ? null : round(profitBase, 2),
    profit_forecast_method: "2y profit = current profit base * (1 + expected_cagr)^2; expected_cagr is a conservative blend of profit growth, revenue growth, ROE, cashflow quality, valuation pressure, and business-logic validation.",
    profit_forecast_confidence: confidence,
    forecast_assumptions: [
      profit != null ? `净利润同比${round(profit * 100, 1)}%作为主要增长锚` : null,
      rev != null ? `营收同比${round(rev * 100, 1)}%用于约束利润增速可持续性` : null,
      roe != null ? `ROE约${round(roe * 100, 1)}%用于约束资本回报质量` : null,
      ...adjustments
    ].filter(Boolean),
    forecast_gaps: gaps
  };
}

function buildKillConditions(candidate, fundamentals) {
  const industry = fundamentals.industry || "所属行业";
  const pe = num(fundamentals.pe);
  const valuationKill = pe != null && pe >= 100
    ? "PE维持100倍以上且下一季利润没有明显加速，视为估值透支，退出长期组合"
    : "估值继续扩张但利润/订单/现金流没有同步兑现，退出长期组合";
  return [
    "连续两个季度营收或扣非净利润同比转负，且没有一次性因素解释",
    "经营现金流连续两个季度明显弱于净利润，利润质量被证伪",
    `${industry} 景气度或技术路线发生反转，公司原有增长叙事失效`,
    "核心客户、订单、产品竞争力或监管环境出现重大负面变化",
    valuationKill,
    "跌破长期趋势且基本面同步恶化，不用技术反弹理由硬扛"
  ];
}

function computeEntryTiming(row, bars) {
  const indicators = row.indicators || (Array.isArray(bars) && bars.length ? computeIndicators(bars) : {});
  const trendStructure = num(row.trend_score, null) ?? clamp(50 + num(indicators.recent_return_20d, 0) * 500);
  const close = num(row.close ?? indicators.close);
  const ema20 = num(indicators.ema20);
  const vr = num(indicators.volume_ratio, 1);
  let drawdown = 50;
  if (close != null && ema20 != null && ema20 > 0) {
    const dist = (close - ema20) / ema20;
    if (dist >= -0.03 && dist <= 0.04) drawdown = 76;
    else if (dist > 0.08) drawdown = 32;
    else if (dist < -0.08) drawdown = 38;
  }
  let volume = 45;
  if (vr >= 1.2 && vr <= 2.8) volume = 70;
  else if (vr > 3.5) volume = 50;
  const chase = num(row.chase_risk_score, 30);
  const realtimeAdj = 100 - chase;
  return round(clamp(trendStructure * 0.35 + drawdown * 0.25 + volume * 0.2 + realtimeAdj * 0.2));
}

function businessLogicSummary(row, fundamentals, confidence) {
  const industry = fundamentals.industry || row.industry || row.sector || "未知行业";
  const parts = [
    `${row.name || row.symbol} 的长期逻辑应围绕 ${industry} 的产业需求、公司规模/客户地位和业绩兑现来验证。`
  ];
  if (confidence === "high") {
    parts.push("当前增长、盈利和估值证据相对完整，可进入半年到2年跟踪框架。");
  } else if (confidence === "medium") {
    parts.push("已有部分财务支撑，但仍需要后续财报或行业证据确认持续性。");
  } else {
    parts.push("证据链不完整，不能只凭题材或短线强势判断长期价值。");
  }
  return parts.join("");
}

function sanitizeSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return snapshot;
  const out = { ...snapshot };
  if (typeof out.reason === "string" && out.reason.length > 180) {
    if (out.reason.includes("ProxyError") || out.reason.includes("Connection refused")) {
      out.reason = "fundamentals_provider_proxy_unavailable";
    } else if (out.reason.includes("Max retries exceeded")) {
      out.reason = "fundamentals_provider_retry_exhausted";
    } else {
      out.reason = `${out.reason.slice(0, 177)}...`;
    }
  }
  return out;
}

function classifyBucket(scores, evidenceGapCount, row) {
  const longScore = scores.long_growth_score;
  const valuation = scores.valuation_discipline_score;
  const earnings = scores.earnings_support_score;
  const leadership = scores.industry_leadership_score;
  const chase = num(row.chase_risk_score, 0);
  if (evidenceGapCount >= 7 || earnings < 35 || scores.business_logic_score < 35) return "reject";
  if (longScore >= 72 && earnings >= 60 && leadership >= 62 && valuation >= 38 && chase < 75) return "core";
  if (longScore >= 62 && earnings >= 48 && valuation >= 28) return "satellite";
  if (longScore >= 50 || scores.business_logic_score >= 55) return "watchlist";
  return "reject";
}

function weightsForBucket(bucket, valuationScore) {
  if (bucket === "core") {
    const initial = valuationScore >= 45 ? 0.08 : 0.05;
    return { suggested_initial_weight: initial, max_weight: 0.15 };
  }
  if (bucket === "satellite") {
    const initial = valuationScore >= 35 ? 0.05 : 0.03;
    return { suggested_initial_weight: initial, max_weight: 0.08 };
  }
  return { suggested_initial_weight: 0, max_weight: 0 };
}

function buildTrackingMetrics(fundamentals) {
  const metrics = ["营收同比增速", "净利润/扣非净利润同比", "毛利率与净利率趋势", "经营现金流质量", "研发费用率/新产品进展"];
  if (fundamentals.industry) metrics.push(`${fundamentals.industry} 行业景气度和订单变化`);
  return metrics;
}

function buildCandidate(row, fundamentals, peerContext, bars) {
  const growth = scoreGrowthQuality(fundamentals);
  const earnings = scoreEarningsSupport(fundamentals);
  const valuation = scoreValuationDiscipline(fundamentals);
  const leadership = scoreIndustryLeadership(row, fundamentals, peerContext);
  const business = scoreBusinessLogic(row, fundamentals, { growth, earnings, valuation, leadership });
  const evidenceGaps = [...new Set([
    ...growth.gaps,
    ...earnings.gaps,
    ...valuation.gaps,
    ...leadership.gaps,
    ...business.gaps
  ])];
  const evidence = [...new Set([
    ...growth.evidence,
    ...earnings.evidence,
    ...valuation.evidence,
    ...leadership.evidence,
    ...business.evidence
  ])];
  const longGrowthScore = round(
    growth.score * 0.25 +
      leadership.score * 0.2 +
      earnings.score * 0.2 +
      valuation.score * 0.15 +
      business.score * 0.2
  );
  const scores = {
    long_growth_score: longGrowthScore,
    growth_quality_score: growth.score,
    industry_leadership_score: leadership.score,
    earnings_support_score: earnings.score,
    valuation_discipline_score: valuation.score,
    business_logic_score: business.score
  };
  const bucket = classifyBucket(scores, evidenceGaps.length, row);
  const weights = weightsForBucket(bucket, valuation.score);
  const confidence = evidenceGaps.length <= 2 ? "high" : evidenceGaps.length <= 5 ? "medium" : "low";
  const entryTimingScore = computeEntryTiming(row, bars);
  const forecast = computeExpectedCagr(fundamentals, scores);
  const killConditions = buildKillConditions({ bucket, ...scores }, fundamentals);
  for (const gap of forecast.forecast_gaps) {
    if (!evidenceGaps.includes(gap)) evidenceGaps.push(gap);
  }
  return {
    symbol: row.symbol,
    name: row.name || row.symbol,
    bucket,
    long_growth_score: longGrowthScore,
    entry_timing_score: entryTimingScore,
    ...weights,
    growth_quality_score: growth.score,
    industry_leadership_score: leadership.score,
    earnings_support_score: earnings.score,
    valuation_discipline_score: valuation.score,
    business_logic_score: business.score,
    expected_cagr: forecast.expected_cagr,
    expected_cagr_pct: forecast.expected_cagr_pct,
    profit_forecast_2y: forecast.profit_forecast_2y,
    profit_base: forecast.profit_base,
    profit_forecast_confidence: forecast.profit_forecast_confidence,
    profit_forecast_method: forecast.profit_forecast_method,
    forecast_assumptions: forecast.forecast_assumptions,
    business_logic_confidence: confidence,
    business_logic_summary: businessLogicSummary(row, fundamentals, confidence),
    evidence,
    evidence_gaps: evidenceGaps,
    add_conditions: [
      "下一季营收/利润继续验证增长逻辑",
      "估值未继续明显扩张",
      entryTimingScore >= 65 ? "入场节奏尚可，可分批而非一次性" : "等待回撤至更合理技术位置"
    ],
    reduce_conditions: [
      "连续两个季度收入或利润增速显著下滑",
      "经营现金流与利润明显背离",
      "估值扩张但业绩没有同步兑现",
      "行业技术路线或竞争格局恶化"
    ],
    kill_conditions: killConditions,
    quarterly_tracking_metrics: buildTrackingMetrics(fundamentals),
    major_risks: [
      "估值杀跌风险",
      "业绩兑现不及预期",
      "行业景气度下行",
      "技术路线变化或竞争加剧",
      "免费数据源字段不完整导致证据链不足"
    ],
    fundamentals_snapshot: sanitizeSnapshot(compactFundamentalsSnapshot(fundamentals)),
    source_scan: {
      final_score: row.final_score ?? null,
      candidate_stage: row.candidate_stage ?? null,
      chase_risk_score: row.chase_risk_score ?? null,
      realtime_overlay_included_in_alpha: row.realtime_overlay?.included_in_alpha ?? false
    }
  };
}

function buildPeerContext(rows, fundamentalsBySymbol) {
  const out = {};
  for (const row of rows) {
    const f = fundamentalsBySymbol.get(row.symbol) || {};
    const industry = f.industry || row.industry || row.sector || "unknown";
    const cap = num(f.total_market_cap ?? f.float_market_cap ?? row.total_market_cap);
    if (!Number.isFinite(cap) || cap <= 0) continue;
    out[industry] = out[industry] || [];
    out[industry].push({ symbol: row.symbol, cap });
  }
  return out;
}

async function resolveRows(options = {}) {
  if (Array.isArray(options.symbols) && options.symbols.length) {
    return uniqueRows(options.symbols.map((s) => ({ symbol: normalizeSymbol(s), name: normalizeSymbol(s) })));
  }
  const source = String(options.source || "scan_top").toLowerCase();
  if (source !== "scan_top") {
    throw new Error('long_growth_portfolio source must be "scan_top" or provide symbols[]');
  }
  const limit = Math.max(1, Math.min(30, Number(options.limit || 8)));
  const scan = await runMarketScan({
    topN: Math.max(limit, 8),
    maxSymbols: Math.max(Number(options.max_symbols || options.maxSymbols || 30), limit),
    detailLevel: "compact",
    depth: options.depth || "balanced",
    scanMode: options.scan_mode || "default",
    sortBy: options.sort_by || "final_score",
    research_queue_limit: Math.max(limit, 5),
    write: options.write_scan !== false
  });
  const rows = []
    .concat(scan.confirmation_candidates || [])
    .concat(scan.early_watch_candidates || [])
    .concat(scan.strong_candidates || [])
    .concat(scan.watch_candidates || [])
    .concat(scan.recommendations || [])
    .filter((r) => r && !r.skipped)
    .slice(0, limit * 3);
  return uniqueRows(rows).slice(0, limit);
}

async function fetchBarsForRow(symbol) {
  try {
    const resolved = resolveSymbolData(symbol, 160, { useCase: "scan" });
    return Array.isArray(resolved?.bars) ? resolved.bars : [];
  } catch (_) {
    return [];
  }
}

async function runLongGrowthPortfolio(options = {}) {
  const rows = await resolveRows(options);
  const fundamentalsBySymbol = new Map();
  await Promise.all(
    rows.map(async (row) => {
      const raw = await fetchFundamentalsWithFallback(row.symbol, { optional: true, retries: 1 });
      const tech = classifyTechStock({ ...row, industry: raw?.industry }, config.scanner?.tech_mode || {});
      fundamentalsBySymbol.set(row.symbol, {
        ...raw,
        tech_category: row.tech_category || tech.category || null
      });
    })
  );
  const peerContext = buildPeerContext(rows, fundamentalsBySymbol);
  const candidates = [];
  for (const row of rows) {
    const fundamentals = fundamentalsBySymbol.get(row.symbol) || { skipped: true };
    const bars = row._bars || (await fetchBarsForRow(row.symbol));
    candidates.push(buildCandidate(row, fundamentals, peerContext, bars));
  }

  const byScore = (a, b) => b.long_growth_score - a.long_growth_score;
  const core = candidates.filter((c) => c.bucket === "core").sort(byScore);
  const satellite = candidates.filter((c) => c.bucket === "satellite").sort(byScore);
  const watchlist = candidates.filter((c) => c.bucket === "watchlist").sort(byScore);
  const reject = candidates.filter((c) => c.bucket === "reject").sort(byScore);
  const sectorWeights = {};
  for (const c of core.concat(satellite)) {
    const industry = c.fundamentals_snapshot?.industry || "unknown";
    sectorWeights[industry] = round((sectorWeights[industry] || 0) + c.suggested_initial_weight, 4);
  }
  const riskSummary = [];
  for (const [industry, weight] of Object.entries(sectorWeights)) {
    if (weight > 0.35) riskSummary.push(`${industry} 初始行业暴露${round(weight * 100, 1)}%，超过35%上限，需要压降。`);
  }
  if (candidates.some((c) => c.business_logic_confidence === "low")) {
    riskSummary.push("部分候选财务/行业证据缺口较多，不能只凭题材进入核心仓。");
  }
  if (!core.length) riskSummary.push("当前没有满足核心仓标准的标的，组合应偏观察或卫星小仓验证。");

  return {
    ok: true,
    module: "long_growth_portfolio",
    banner: SCANNER_BANNER,
    advice: SCANNER_ADVICE,
    holding_period: options.holding_period || DEFAULT_HOLDING_PERIOD,
    theme: options.theme || DEFAULT_THEME,
    portfolio_summary: {
      ...PORTFOLIO_TARGETS,
      candidate_count: candidates.length,
      core_count: core.length,
      satellite_count: satellite.length,
      watchlist_count: watchlist.length,
      reject_count: reject.length,
      sector_initial_weights: sectorWeights
    },
    core_candidates: core,
    satellite_candidates: satellite,
    watchlist,
    reject_list: reject,
    risk_summary: riskSummary,
    not_financial_advice: true
  };
}

function formatCandidateLine(c) {
  const cagr = c.expected_cagr_pct == null ? "CAGR缺证据" : `预期CAGR ${c.expected_cagr_pct}%`;
  const kill = Array.isArray(c.kill_conditions) && c.kill_conditions.length ? `硬卖出：${c.kill_conditions[0]}` : "硬卖出：等待财报/趋势证伪";
  return `- ${c.symbol} ${c.name}: 长期分${c.long_growth_score} / 入场${c.entry_timing_score} / ${cagr} / 初始仓位${round(c.suggested_initial_weight * 100, 1)}%，${c.business_logic_summary} ${kill}`;
}

function buildLongGrowthPortfolioTextSummary(report) {
  const lines = [
    "长期科技成长组合研究（半年到2年，BACKTEST / RESEARCH ONLY，非投资建议）",
    `组合结论：核心${report.core_candidates.length}只，卫星${report.satellite_candidates.length}只，观察${report.watchlist.length}只，剔除${report.reject_list.length}只。`
  ];
  lines.push("核心仓：");
  lines.push(...(report.core_candidates.length ? report.core_candidates.map(formatCandidateLine) : ["- 暂无，说明当前证据链还不够硬。"]));
  lines.push("卫星仓：");
  lines.push(...(report.satellite_candidates.length ? report.satellite_candidates.map(formatCandidateLine) : ["- 暂无。"]));
  lines.push("观察名单：");
  lines.push(...(report.watchlist.length ? report.watchlist.map((c) => `- ${c.symbol} ${c.name}: ${c.business_logic_summary} 需要等待：${c.add_conditions[0]}`) : ["- 暂无。"]));
  lines.push("拒绝/暂不纳入：");
  lines.push(...(report.reject_list.length ? report.reject_list.map((c) => `- ${c.symbol} ${c.name}: 证据缺口 ${c.evidence_gaps.slice(0, 4).join(", ") || "长期分不足"}`) : ["- 暂无。"]));
  lines.push("卖出纪律：");
  const exitSamples = report.core_candidates.concat(report.satellite_candidates).slice(0, 3);
  lines.push(...(exitSamples.length ? exitSamples.map((c) => `- ${c.symbol} ${c.name}: ${c.kill_conditions[0]}`) : ["- 当前无持仓候选，暂不生成卖出纪律。"]));
  lines.push("总风险：");
  lines.push(...(report.risk_summary.length ? report.risk_summary.map((r) => `- ${r}`) : ["- 主要关注估值、业绩兑现、行业景气和流动性风险。"]));
  lines.push("下一步动作：核心/卫星候选再跑 alpha_research 验证入场质量；观察名单等财报或回调触发。");
  return lines.join("\n");
}

module.exports = {
  runLongGrowthPortfolio,
  buildLongGrowthPortfolioTextSummary,
  normalizeSymbol,
  scoreGrowthQuality,
  scoreEarningsSupport,
  scoreValuationDiscipline,
  scoreIndustryLeadership,
  scoreBusinessLogic,
  computeExpectedCagr,
  buildCandidate
};
