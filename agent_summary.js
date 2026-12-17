const fs = require("fs");
const path = require("path");
const config = require("./config.json");
const { readTrades } = require("./trade_journal");
const { getSignal } = require("./signal_engine");
const { getStrategyNames, EQUITY_CURVE_PATH } = require("./backtest");
const { getSentiment } = require("./sentiment_engine");
const { readLatestScanResults, SCANNER_BANNER, SCANNER_ADVICE } = require("./market_scanner");
const { allocatePortfolio } = require("./portfolio_allocator");
const { getLatestBarWithSource } = require("./data_provider");
const { isLimitUpLocked, isLimitDownLocked } = require("./a_share_limits");
const { regimeScanHints } = require("./research/regime_gate");
const { resolveMarketRegimeForScan } = require("./market_scanner");
const {
  buildDualTrackSnapshot,
  getRecentHumanTrades,
  getRecentAgentTrades,
  buildMergedSectorDistribution,
  getMergedPositionSymbols,
  getSectorsAtCap
} = require("./dual_drive_coordinator");

const SUMMARY_POOL_CONCURRENCY = 5;

async function runPoolConcurrent(items, concurrency, fn) {
  const list = [...items];
  if (!list.length) return [];
  const results = new Array(list.length);
  let idx = 0;
  async function worker() {
    while (idx < list.length) {
      const i = idx;
      idx += 1;
      try {
        results[i] = await fn(list[i], i);
      } catch (e) {
        results[i] = { error: e.message || String(e) };
      }
    }
  }
  const workers = Math.min(Math.max(1, concurrency), list.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

function collectSummarySymbols(dualTrack) {
  const fromConfig = config.default_symbols || [];
  const fromPositions = getMergedPositionSymbols(dualTrack);
  return [...new Set([...fromConfig, ...fromPositions].filter(Boolean))];
}

function resolvePrevClose(latestResolved) {
  const bar = latestResolved?.bar;
  if (!bar) return null;
  if (Number.isFinite(bar.prev_close) && bar.prev_close > 0) return bar.prev_close;
  const bars = latestResolved.bars || [];
  if (bars.length >= 2) {
    const sorted = bars.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const idx = sorted.findIndex((b) => String(b.date).slice(0, 10) === String(bar.date).slice(0, 10));
    if (idx > 0 && Number.isFinite(sorted[idx - 1].close)) return sorted[idx - 1].close;
  }
  if (Number.isFinite(bar.open) && bar.open > 0) return bar.open;
  return Number.isFinite(bar.close) ? bar.close : null;
}

async function getTodaySignalSummary(symbols, concurrency = SUMMARY_POOL_CONCURRENCY) {
  const list = [...new Set((symbols || []).filter(Boolean))];
  return runPoolConcurrent(list, concurrency, async (symbol) => {
    try {
      const signal = getSignal(symbol);
      return {
        symbol,
        action: signal.action,
        reason: signal.reasons[0] || "No reason"
      };
    } catch (e) {
      return {
        symbol,
        action: "HOLD",
        reason: e.message || "signal failed"
      };
    }
  });
}

async function getSentimentSummary(symbols, concurrency = SUMMARY_POOL_CONCURRENCY) {
  const list = [...new Set((symbols || []).filter(Boolean))];
  return runPoolConcurrent(list, concurrency, async (symbol) => {
    try {
      const sentiment = await getSentiment(symbol);
      return {
        symbol,
        sentiment_score: sentiment.sentiment_score,
        sentiment_label: sentiment.sentiment_label,
        confidence: sentiment.confidence,
        source: sentiment.source,
        news_source: sentiment.news_source,
        headline_count: sentiment.headline_count,
        top_reason: sentiment.top_reasons[0] || "No sentiment reason"
      };
    } catch (e) {
      return {
        symbol,
        sentiment_score: 0,
        sentiment_label: "neutral",
        confidence: 0,
        source: "error_degraded",
        news_source: "error",
        headline_count: 0,
        top_reason: e.message || "sentiment failed"
      };
    }
  });
}

function buildRiskReminders(dualTrack) {
  const reminders = [
    "BACKTEST / RESEARCH ONLY",
    "NOT FINANCIAL ADVICE",
    "No real broker connection, no API key usage",
    "No leverage, no short, no margin trading",
    `Buy size must be ${config.min_lot_size} shares per lot`,
    `Max single trade notional: ${config.max_single_trade_notional}`,
    `Max daily trades: ${config.max_daily_trades}`,
    `Max position per symbol: ${(config.max_position_pct_per_symbol * 100).toFixed(0)}%`,
    `Max total position: ${(config.max_total_position_pct * 100).toFixed(0)}%`,
    `Minimum cash reserve: ${(config.min_cash_reserve_pct * 100).toFixed(0)}%`
  ];

  const humanState = dualTrack.human_state;
  const totalPositionValue = Object.values(humanState.positions || {}).reduce(
    (acc, p) => acc + p.shares * p.avgPrice,
    0
  );
  const equity = humanState.cash + totalPositionValue;
  if (equity > 0) {
    const cashPct = humanState.cash / equity;
    if (cashPct < config.min_cash_reserve_pct) {
      reminders.push("Warning: cash reserve below configured minimum");
    }
  }

  const maxPerSector = config.scanner?.max_symbols_per_sector ?? 3;
  const sectorDistribution = buildMergedSectorDistribution(dualTrack);
  for (const { sector, count } of getSectorsAtCap(sectorDistribution, maxPerSector)) {
    reminders.push(
      `【风控顾问】：当前账户在 [${sector}] 暴露已达配置上限（${count}/${maxPerSector}），系统已对该板块执行漏斗熔断顺延，请队长暂停实盘开仓该行业。`
    );
  }

  for (const sym of getMergedPositionSymbols(dualTrack)) {
    try {
      const latest = getLatestBarWithSource(sym);
      const bar = latest?.bar;
      if (!bar) continue;
      const prevClose = resolvePrevClose(latest);
      const name = bar.name || bar.symbol_name || "";
      if (isLimitUpLocked(bar, prevClose, sym, name)) {
        reminders.push(
          `【流动性锁死】${sym} 一字涨停，买入通道截断；持仓无法加仓，请评估流动性风险。`
        );
      }
      if (isLimitDownLocked(bar, prevClose, sym, name)) {
        reminders.push(
          `【流动性锁死】${sym} 一字跌停，卖出通道截断；持仓无法减仓，请评估流动性风险。`
        );
      }
    } catch (_) {
      /* skip single-symbol bar failure */
    }
  }

  return reminders;
}

function formatScanPick(row) {
  if (!row) return "none";
  const a = row.alpha_stability_score != null ? `, alpha_stability=${row.alpha_stability_score}` : "";
  return `${row.symbol} ${row.name} (final=${row.final_score}, trend=${row.trend_score}, sentiment=${row.sentiment_score}${a})`;
}

function buildAlphaStabilityHints(dualTrack) {
  const latest = readLatestScanResults();
  const rows = [...(latest?.results || []), ...(latest?.summary?.top5 || [])];
  const bySym = new Map();
  for (const r of rows) {
    if (r && r.symbol && !bySym.has(r.symbol)) bySym.set(r.symbol, r);
  }
  const syms = getMergedPositionSymbols(dualTrack);
  return syms.map((sym) => {
    const hit = bySym.get(sym);
    return {
      symbol: sym,
      alpha_stability_score: hit?.alpha_stability_score ?? null,
      matched_scan_row: Boolean(hit)
    };
  });
}

function getRecentTradesLegacy(limit = 3) {
  return readTrades().slice(-limit).reverse();
}

function formatTradeLine(t) {
  const ts = t.timestamp || t.date || "n/a";
  return `- ${ts} ${t.symbol} ${t.action} ${t.shares}@${t.price}${t.owner ? ` [${t.owner}]` : ""}`;
}

async function buildAgentSummaryPayload(dualTrack, extras = {}) {
  const {
    todaySignalSummary = [],
    sentimentSummary = [],
    latestScan = null,
    portfolioAllocation = null,
    alphaStabilityHints = [],
    riskReminders = [],
    equityCurveInfo = null,
    marketRegime = null
  } = extras;

  const humanRecentTrades = getRecentHumanTrades(3);
  const agentRecentTrades = getRecentAgentTrades(3);
  const scanSummary = latestScan?.summary || null;
  const recommendations = latestScan?.recommendations || [];
  const portfolio = portfolioAllocation || allocatePortfolio(recommendations);
  const humanState = dualTrack.human_state;
  const resolvedRegime = marketRegime || latestScan?.summary?.current_regime || null;
  const regimeHints = resolvedRegime ? regimeScanHints(resolvedRegime) : [];

  return {
    simulation_only: true,
    banner: SCANNER_BANNER,
    advice: SCANNER_ADVICE,
    current_cash: humanState.cash,
    agent_incubated_cash: dualTrack.agent_incubated_cash,
    currency: config.base_currency,
    current_positions: {
      human_real_positions: dualTrack.human_real_positions,
      agent_incubated_positions: dualTrack.agent_incubated_positions,
      merged_positions: dualTrack.merged_positions,
      merged_position_list: dualTrack.merged_position_list
    },
    recent_trades: {
      human_ledger: humanRecentTrades,
      agent_paper: agentRecentTrades
    },
    recent_trades_legacy: getRecentTradesLegacy(3),
    today_signal_summary: todaySignalSummary,
    sentiment_summary: sentimentSummary,
    sentiment_display_only: true,
    market_scanner_summary: scanSummary
      ? {
          generated_at: latestScan.generated_at,
          output_file: latestScan.output_file,
          strongest_trend: scanSummary.strongest_trend,
          strongest_sentiment: scanSummary.strongest_sentiment,
          top5: scanSummary.top5 || [],
          current_regime: scanSummary.current_regime || resolvedRegime,
          rejected_factor_count: scanSummary.rejected_factor_count ?? null
        }
      : null,
    market_regime: resolvedRegime,
    regime_risk_hints: regimeHints,
    strategies: getStrategyNames(),
    latest_equity_curve: equityCurveInfo,
    portfolio_allocation: portfolio,
    portfolio_risk: portfolio.portfolio_risk,
    allocation_mode: portfolio.allocation_mode,
    concentration_warning: portfolio.concentration_warning,
    allocation_reason: portfolio.allocation_reason || [],
    research_quality_score: scanSummary?.top5?.[0]?.research_quality_score ?? null,
    alpha_stability_hints: alphaStabilityHints,
    risk_reminders: riskReminders,
    dual_track: {
      human_position_count: Object.keys(dualTrack.human_real_positions).length,
      agent_position_count: Object.keys(dualTrack.agent_incubated_positions).length,
      merged_sector_distribution: buildMergedSectorDistribution(dualTrack),
      merged_position_count: dualTrack.merged_position_list?.length ?? 0
    }
  };
}

async function buildAgentSummary() {
  const dualTrack = buildDualTrackSnapshot();
  const symbols = collectSummarySymbols(dualTrack);
  const latestScan = readLatestScanResults();
  const recommendations = latestScan?.recommendations || [];

  const [todaySignalSummary, sentimentSummary] = await Promise.all([
    getTodaySignalSummary(symbols, SUMMARY_POOL_CONCURRENCY),
    getSentimentSummary(symbols, SUMMARY_POOL_CONCURRENCY)
  ]);

  const alphaStabilityHints = buildAlphaStabilityHints(dualTrack);
  const riskReminders = buildRiskReminders(dualTrack);

  let equityCurveInfo = null;
  if (fs.existsSync(EQUITY_CURVE_PATH)) {
    try {
      const curve = JSON.parse(fs.readFileSync(EQUITY_CURVE_PATH, "utf8"));
      const points = curve.points || [];
      equityCurveInfo = {
        file: path.basename(EQUITY_CURVE_PATH),
        strategy: curve.strategy || null,
        symbol: curve.symbol || null,
        points: points.length,
        last_equity: points.length ? points[points.length - 1].equity : null
      };
    } catch (_) {
      equityCurveInfo = { file: path.basename(EQUITY_CURVE_PATH), error: "Unreadable equity curve file" };
    }
  }

  let marketRegime = latestScan?.summary?.current_regime || null;
  if (!marketRegime || marketRegime.regime === "unknown") {
    try {
      marketRegime = await resolveMarketRegimeForScan(new Map());
    } catch (_) {
      marketRegime = { regime: "unknown" };
    }
  }

  const payload = await buildAgentSummaryPayload(dualTrack, {
    todaySignalSummary,
    sentimentSummary,
    latestScan,
    portfolioAllocation: allocatePortfolio(recommendations),
    alphaStabilityHints,
    riskReminders,
    equityCurveInfo,
    marketRegime
  });

  const humanRecentTrades = payload.recent_trades.human_ledger;
  const agentRecentTrades = payload.recent_trades.agent_paper;
  const portfolioAllocation = payload.portfolio_allocation;

  const textLines = [
    "=== AGENT SUMMARY (BACKTEST / RESEARCH ONLY) ===",
    SCANNER_ADVICE,
    `Human mirror cash: ${payload.current_cash.toFixed(2)} ${config.base_currency}`,
    `Agent incubated cash: ${payload.agent_incubated_cash.toFixed(2)} ${config.base_currency}`,
    `Human real positions: ${Object.keys(dualTrack.human_real_positions).length}`,
    `Agent incubated positions: ${Object.keys(dualTrack.agent_incubated_positions).length}`,
    `Available strategies: ${getStrategyNames().join(", ")}`,
    "Recent human ledger trades:",
    ...(humanRecentTrades.length
      ? humanRecentTrades.map((t) => formatTradeLine(t))
      : ["- No human ledger trades"]),
    "Recent agent paper trades:",
    ...(agentRecentTrades.length
      ? agentRecentTrades.map((t) => formatTradeLine(t))
      : ["- No agent paper trades"]),
    "Today's signals:",
    ...todaySignalSummary.map((s) => `- ${s.symbol}: ${s.action} (${s.reason})`),
    "Sentiment summary (display-only):",
    ...sentimentSummary.map(
      (s) =>
        `- ${s.symbol}: ${s.sentiment_label} (${s.sentiment_score}, confidence=${s.confidence}) - ${s.top_reason}`
    ),
    "Market scanner:",
    ...(latestScan?.summary
      ? [
          `- Market regime: ${latestScan.summary.current_regime?.regime || marketRegime?.regime || "unknown"}`,
          ...(regimeScanHints(marketRegime || latestScan.summary.current_regime || {}).map((h) => `  ${h}`)),
          `- Strongest trend: ${formatScanPick(latestScan.summary.strongest_trend)}`,
          `- Strongest sentiment: ${formatScanPick(latestScan.summary.strongest_sentiment)}`,
          "- Final Top5:",
          ...((latestScan.summary.top5 || []).length
            ? latestScan.summary.top5.map((row, idx) => `  ${idx + 1}. ${formatScanPick(row)}`)
            : ["  none"])
        ]
      : ["- No scanner_results.json yet. Run: node index.js scan"]),
    ...(equityCurveInfo
      ? [
          `Latest equity curve: ${equityCurveInfo.file} (${equityCurveInfo.strategy || "n/a"}, points=${equityCurveInfo.points || 0})`
        ]
      : ["Latest equity curve: none"]),
    "Portfolio allocation (research-only):",
    `- mode=${portfolioAllocation.allocation_mode}, risk=${portfolioAllocation.portfolio_risk.level}, concentration_warning=${portfolioAllocation.concentration_warning}`,
    ...(portfolioAllocation.weights || [])
      .slice(0, 5)
      .map((w, idx) => `  ${idx + 1}. ${w.symbol} ${w.name} weight=${(w.weight * 100).toFixed(2)}%`),
    "Alpha stability (from last scanner rows, if symbol overlapped):",
    ...(alphaStabilityHints.length
      ? alphaStabilityHints.map(
          (h) =>
            `  - ${h.symbol}: score=${h.alpha_stability_score ?? "n/a"} matched_scan=${h.matched_scan_row}`
        )
      : ["  - no positions"]),
    "Risk reminders:",
    ...riskReminders.map((r) => `- ${r}`)
  ];

  return {
    text: textLines.join("\n"),
    json: payload
  };
}

module.exports = {
  runPoolConcurrent,
  getTodaySignalSummary,
  getSentimentSummary,
  buildAgentSummaryPayload,
  buildAgentSummary
};
