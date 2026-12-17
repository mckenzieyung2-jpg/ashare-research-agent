#!/usr/bin/env node
const { getSignal } = require("./signal_engine");
const { executePaper } = require("./paper_executor");
const { readTrades } = require("./trade_journal");
const { reviewStrategy, buildReviewTextSummary } = require("./strategy_review");
const { buildAgentSummary } = require("./agent_summary");
const {
  getMarketData,
  getDataProviderHealth,
  resolveSymbolBarsForRange,
  resolveAlphaResearchWindow
} = require("./data_provider");
const { runBacktest, compareStrategies, compareBasket, getStrategyNames, EQUITY_CURVE_PATH } = require("./backtest");
const { optimizeParameters } = require("./parameter_optimizer");
const { getSentiment, buildSentimentTextSummary } = require("./sentiment_engine");
const { buildMultiTimeframeSignal, buildMultiTimeframeTextSummary } = require("./multi_timeframe_signal");
const { runMarketScan, SCANNER_BANNER, SCANNER_ADVICE, formatChatCandidateSummary } = require("./market_scanner");
const { getRealLatestBar, ensureExchangeSymbol } = require("./real_data");
const { getLatestBar: getMockLatestBar } = require("./mock_data");
const { buildPairsSignal, runPairsBacktest, runPairsUniverse } = require("./pairs_trading");
const { syncPositions } = require("./position_manager");
const { buildPositionAdvice } = require("./position_advisor");
const { appendHumanTrade, listHumanTrades, HUMAN_LEDGER_PATH } = require("./human_ledger");
const research = require("./research");
const { computeCorrelationMatrix } = require("./correlation");
const { buildDailyContextPacket, PACKET_PATH } = require("./daily_post_market");
const { reconcilePaperFromLedger } = require("./position_reconcile");
const {
  resolveOutputMode,
  parseOutputToken,
  compactAlphaResearchReport,
  compactBacktestResult,
  compactCompareResult,
  compactCompareBasketResult,
  compactPairBacktestResult,
  buildBacktestTextSummary,
  buildCompareTextSummary,
  buildAlphaResearchTextSummary,
  emitReport
} = require("./output_format");
const config = require("./config.json");
const { runResearchPipelineCli } = require("./research_pipeline/cli_bridge");

function resolveSimOutputMode(fallback = "compact") {
  let mode = fallback;
  for (const tok of process.argv.slice(3)) {
    const parsed = parseOutputToken(tok);
    if (parsed) mode = parsed;
  }
  return mode;
}

const SCAN_MODE_SET = new Set(["default", "momentum", "value", "breakout", "volume_price"]);
const SORT_BY_SET = new Set(["final_score", "rank_score", "recent_return_5d", "volume_ratio", "volatility", "mode_score"]);
const PRE_SORT_BY_SET = new Set(["pct_chg", "amount", "turnover", "composite"]);
const SOURCE_CLI_SET = new Set(["tushare", "sina", "tencent", "eastmoney"]);
const DEPTH_CLI_SET = new Set(["fast", "balanced", "full"]);

function printUsage() {
  console.log("Usage:");
  console.log("  node index.js data");
  console.log("  node index.js signal 600519.SH");
  console.log("  node index.js pair-signal 600519.SH 000001.SZ");
  console.log("  node index.js mtf-signal 600519.SH");
  console.log("  node index.js sentiment 600519.SH");
  console.log("  node index.js quote 600519.SH");
  console.log("  node index.js scan [max_symbols] [detail_level]");
  console.log("  node index.js post-market [max_symbols] [scan_top_k] [pairs_top_k]");
  console.log("  node index.js correlation-matrix 600519.SH,000001.SZ,002594.SZ [days]");
  console.log("  node index.js post-market [max_symbols] [scan_top_k] [pairs_top_k]");
  console.log("  node index.js best-candidates [top_n] [max_symbols] [price_max]");
  console.log("  node index.js best-candidates-chat [top_n] [max_symbols] [price_max]");
  console.log("  node index.js paper-buy 600519.SH 100");
  console.log("  node index.js paper-sell 600519.SH 100");
  console.log("  node index.js sync-positions '{\"positions\":[...],\"cash\":10000}'");
  console.log("  node index.js record-human-trade '{\"symbol\":\"600519.SH\",\"action\":\"BUY\",\"shares\":100,\"price\":1650.5,\"date\":\"2026-05-28\",\"note\":\"主观买入\"}'");
  console.log("  node index.js human-ledger ['{\"symbol\":\"600519.SH\",\"limit\":20}']");
  console.log("  node index.js position-advice");
  console.log("  node index.js journal");
  console.log("  node index.js review");
  console.log("  node index.js agent-summary");
  console.log("  node index.js test-factor-lab");
  console.log("  node index.js test-research");
  console.log("  node index.js research-validation [symbol]");
  console.log("  node index.js full-pipeline-check");
  console.log("  node index.js data-health [symbol] [use_case]");
  console.log("  node index.js backtest 000001.SZ 2026-02-01 2026-04-30 [strategy] [output_mode]");
  console.log("  node index.js compare 000001.SZ 2026-02-01 2026-04-30 [output_mode]");
  console.log("  node index.js parameter-optimize 000001.SZ 2024-01-01 2026-06-30 [strategy] [options_json]");
  console.log("  node index.js pit-universe 2020-01-03 [refresh]");
  console.log("  node index.js pair-backtest 600519.SH 000001.SZ 2026-02-01 2026-04-30");
  console.log("  node index.js pair-universe [top_n] [max_symbols]");
  console.log("  node index.js compare 000001.SZ 2026-02-01 2026-04-30");
  console.log("  node index.js compare-basket 600519.SH,000001.SZ,002594.SZ 2026-02-01 2026-04-30");
  console.log("  node index.js alpha-research 600519.SH [start_date [end_date]] [factor_style] [summary|compact|full]");
  console.log("  node index.js ml-alpha 600519.SH [start_date [end_date]] [summary|compact|full]");
  console.log("  node index.js ml-alpha-portfolio 600519.SH,000001.SZ [start_date [end_date]] [equal|risk_parity|momentum] [summary|compact|full]");
  console.log("  node index.js long-growth-portfolio [symbols_csv|scan_top] [limit] [summary|compact|full]");
  console.log("  node index.js reconcile-positions [apply]");
  console.log("    (omit dates: end=calendar today, start=end - config.alpha_research.default_lookback_calendar_days)");
}

function parseShares(raw) {
  const shares = Number(raw);
  if (!Number.isInteger(shares) || shares <= 0) {
    throw new Error("Shares must be a positive integer");
  }
  return shares;
}

function splitArgvFlags(tokens) {
  const flags = {};
  const rest = [];
  const list = (tokens || []).filter((t) => t !== undefined && t !== null);
  for (let i = 0; i < list.length; i++) {
    const token = String(list[i]).trim();
    const low = token.toLowerCase();
    if (low === "--source" && i + 1 < list.length) {
      const src = String(list[++i]).trim().toLowerCase();
      if (SOURCE_CLI_SET.has(src)) flags.source = src;
    } else if (/^--source=/i.test(token)) {
      const src = token.split("=")[1].trim().toLowerCase();
      if (SOURCE_CLI_SET.has(src)) flags.source = src;
    } else if ((low === "--depth" || low === "--scanner-depth") && i + 1 < list.length) {
      const d = String(list[++i]).trim().toLowerCase();
      if (DEPTH_CLI_SET.has(d)) flags.depth = d;
    } else if (/^--depth=/i.test(token) || /^--scanner-depth=/i.test(token)) {
      const d = token.split("=")[1].trim().toLowerCase();
      if (DEPTH_CLI_SET.has(d)) flags.depth = d;
    } else {
      rest.push(token);
    }
  }
  return { flags, rest };
}

function parseLeadingPositiveInteger(tokens, defaultValue) {
  if (!tokens.length) return { value: defaultValue, rest: tokens };
  const n = Number(tokens[0]);
  if (Number.isInteger(n) && n > 0) return { value: n, rest: tokens.slice(1) };
  return { value: defaultValue, rest: tokens };
}

function parseOptionalPositiveInteger(tokens) {
  if (!tokens.length) return { value: undefined, rest: tokens };
  const n = Number(tokens[0]);
  if (Number.isInteger(n) && n > 0) return { value: n, rest: tokens.slice(1) };
  return { value: undefined, rest: tokens };
}

function parseScanExtraArgs(...tokens) {
  let detailLevel = null;
  let scanMode = null;
  let sortBy = null;
  let preSortBy = null;
  let minAmount = null;
  let maxSymbolsPerSector = null;
  let excludeTechNames = null;
  let requireVolumeSurprise = null;
  let techModeEnabled = null;
  let source = null;
  let depth = null;
  let prePoolSize = null;
  let deepScanSize = null;
  let researchQueueLimit = null;
  let outputMode = null;
  let debug = false;
  for (const raw of tokens) {
    if (raw === undefined || raw === null || String(raw).trim() === "") continue;
    const token = String(raw).trim();
    const low = token.toLowerCase();
    if (["compact", "detailed"].includes(low)) detailLevel = low;
    else if (SCAN_MODE_SET.has(low)) scanMode = low;
    else if (SORT_BY_SET.has(low)) sortBy = low;
    else if (PRE_SORT_BY_SET.has(low)) preSortBy = low;
    else if (/^source=/.test(low)) {
      const src = low.split("=")[1];
      if (SOURCE_CLI_SET.has(src)) source = src;
    } else if (/^depth=/.test(low) || /^scanner_depth=/.test(low)) {
      const d = low.split("=")[1];
      if (DEPTH_CLI_SET.has(d)) depth = d;
    } else if (/^pre_pool_size=/.test(low)) {
      const n = Number(low.split("=")[1]);
      if (Number.isInteger(n) && n > 0) prePoolSize = n;
    } else if (/^deep_scan_size=/.test(low)) {
      const n = Number(low.split("=")[1]);
      if (Number.isInteger(n) && n > 0) deepScanSize = n;
    } else if (/^research_queue_limit=/.test(low)) {
      const n = Number(low.split("=")[1]);
      if (Number.isInteger(n) && n > 0) researchQueueLimit = n;
    } else if (/^output_mode=(compact|full)$/.test(low)) {
      outputMode = low.split("=")[1];
    } else if (/^debug=(true|1)$/i.test(low) || low === "debug") {
      debug = true;
    } else if (/^min_amount=/.test(low)) {
      const n = Number(low.split("=")[1]);
      if (Number.isFinite(n) && n >= 0) minAmount = n;
    } else if (/^max_symbols_per_sector=/.test(low)) {
      const n = Number(low.split("=")[1]);
      if (Number.isInteger(n) && n > 0) maxSymbolsPerSector = n;
    } else if (/^exclude_tech_names=(true|false)/.test(low)) {
      excludeTechNames = low.endsWith("true");
    } else if (/^tech_mode=(true|false)/.test(low)) {
      techModeEnabled = low.endsWith("true");
    } else if (/^require_volume_surprise=(true|false)/.test(low)) {
      requireVolumeSurprise = low.endsWith("true");
    }
  }
  return {
    detailLevel,
    scanMode,
    sortBy,
    preSortBy,
    minAmount,
    maxSymbolsPerSector,
    excludeTechNames,
    requireVolumeSurprise,
    techModeEnabled,
    source,
    depth,
    prePoolSize,
    deepScanSize,
    researchQueueLimit,
    outputMode,
    debug
  };
}

function buildFunnelScanOptions(extra = {}) {
  const opts = {};
  if (extra.preSortBy) opts.preSortBy = extra.preSortBy;
  if (extra.minAmount != null) opts.minAmount = extra.minAmount;
  if (extra.maxSymbolsPerSector != null) opts.maxSymbolsPerSector = extra.maxSymbolsPerSector;
  if (extra.excludeTechNames != null) {
    opts.filterRules = { ...(opts.filterRules || {}), exclude_tech_names: extra.excludeTechNames };
  }
  if (extra.techModeEnabled != null) {
    opts.techMode = { ...(opts.techMode || {}), enabled: extra.techModeEnabled };
  }
  if (extra.requireVolumeSurprise != null) opts.requireVolumeSurprise = extra.requireVolumeSurprise;
  if (extra.source) opts.source = extra.source;
  if (extra.depth) opts.depth = extra.depth;
  if (extra.prePoolSize != null) opts.pre_pool_size = extra.prePoolSize;
  if (extra.deepScanSize != null) opts.deep_scan_size = extra.deepScanSize;
  if (extra.researchQueueLimit != null) opts.research_queue_limit = extra.researchQueueLimit;
  return opts;
}

async function main() {
  const [, , cmd, symbol, sharesRaw, arg5, arg6, arg7] = process.argv;
  try {
    if (!cmd) {
      printUsage();
      process.exit(1);
    }

    if (cmd === "data") {
      const payload = getMarketData(config.default_symbols, 80);
      console.log(
        JSON.stringify(
          {
            data_mode: config.data_mode,
            sources: payload.sources,
            quality_by_symbol: payload.quality_by_symbol,
            rows: payload.rows
          },
          null,
          2
        )
      );
      return;
    }

    if (cmd === "data-health") {
      const targetSymbol = symbol || "600519.SH";
      const useCase = sharesRaw || null;
      const health = getDataProviderHealth(targetSymbol, 30, useCase ? { useCase } : {});
      console.log(JSON.stringify(health, null, 2));
      return;
    }

    if (cmd === "quote") {
      if (!symbol) throw new Error("Symbol is required");
      const normalized = ensureExchangeSymbol(symbol);
      let payload;
      let used = "real";
      try {
        const tick = getRealLatestBar(normalized, { useCase: "quote" });
        const pctChange =
          tick.prev_close && Number.isFinite(tick.prev_close) && tick.prev_close !== 0
            ? (tick.last - tick.prev_close) / tick.prev_close
            : tick.pct_change ?? null;
        payload = {
          symbol: tick.symbol || normalized,
          name: tick.name || null,
          last: tick.last,
          open: tick.open,
          high: tick.high,
          low: tick.low,
          prev_close: tick.prev_close,
          volume: tick.volume,
          amount: tick.amount,
          pct_change: pctChange,
          date: tick.date || null,
          time: tick.time || null,
          provider: tick.provider || "akshare_spot",
          mode: "real_time"
        };
      } catch (e) {
        const failOnMock = config.quote && config.quote.fail_on_mock_fallback === true;
        if (failOnMock) {
          throw new Error(`quote provider failed (no mock fallback): ${e.message}`);
        }
        used = "mock";
        const bar = getMockLatestBar(normalized);
        payload = {
          symbol: bar.symbol,
          name: null,
          last: bar.close,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          prev_close: bar.close,
          volume: bar.volume,
          amount: null,
          pct_change: 0,
          date: bar.date,
          time: null,
          provider: "mock",
          mode: "simulation_only",
          warning: "Real-time provider failed; using mock series instead."
        };
        console.log("WARNING: real-time quote provider failed, using mock data instead.");
        console.log(`DETAIL: ${e.message}`);
      }
      console.log("BACKTEST / RESEARCH ONLY");
      console.log("NOT FINANCIAL ADVICE");
      console.log(JSON.stringify({ source: used, quote: payload }, null, 2));
      return;
    }

    if (cmd === "backtest") {
      if (!symbol || !sharesRaw || !arg5) {
        throw new Error("Usage: node index.js backtest <symbol> <start_date> <end_date> (YYYY-MM-DD)");
      }
      const strategyName = arg6 || "ema_macd_vol";
      let parameterOptions = {};
      if (arg7) parameterOptions = JSON.parse(arg7);
      console.log("BACKTEST ONLY / PAPER TRADE ONLY");
      const result = runBacktest(symbol, sharesRaw, arg5, strategyName, parameterOptions);
      result.equity_curve_file = EQUITY_CURVE_PATH;
      emitReport(result, {
        outputMode: resolveSimOutputMode("compact"),
        compactFn: compactBacktestResult,
        textSummary: buildBacktestTextSummary(result)
      });
      return;
    }

    if (cmd === "parameter-optimize") {
      if (!symbol || !sharesRaw || !arg5) {
        throw new Error("Usage: node index.js parameter-optimize <symbol> <start_date> <end_date> [strategy] [options_json]");
      }
      const strategyName = arg6 || "multi_factor";
      const optimizerOptions = arg7 ? JSON.parse(arg7) : {};
      console.log("BACKTEST / RESEARCH ONLY");
      const result = optimizeParameters({
        ...optimizerOptions,
        symbol,
        startDate: sharesRaw,
        endDate: arg5,
        strategy: strategyName
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (cmd === "pit-universe") {
      if (!symbol || !/^\d{4}-\d{2}-\d{2}$/.test(symbol)) {
        throw new Error("Usage: node index.js pit-universe <as_of YYYY-MM-DD> [refresh]");
      }
      const { loadPitUniverse } = require("./pit_universe");
      const snapshot = loadPitUniverse(symbol, { refresh: sharesRaw === "refresh" });
      console.log("BACKTEST / RESEARCH ONLY");
      console.log(JSON.stringify(snapshot, null, 2));
      return;
    }

    if (cmd === "pair-backtest") {
      if (!symbol || !sharesRaw || !arg5 || !arg6) {
        throw new Error("Usage: node index.js pair-backtest <symbol_a> <symbol_b> <start_date> <end_date> (YYYY-MM-DD)");
      }
      console.log("BACKTEST ONLY / PAPER TRADE ONLY");
      const result = runPairsBacktest(symbol, sharesRaw, arg5, arg6);
      emitReport(result, {
        outputMode: resolveSimOutputMode("compact"),
        compactFn: compactPairBacktestResult,
        textSummary: `${result.pair} ret=${result.metrics?.total_return_pct}% trades=${result.metrics?.trade_events}`
      });
      return;
    }

    if (cmd === "pair-universe") {
      const topN = symbol === undefined ? 10 : Number(symbol);
      const maxSymbols = sharesRaw === undefined ? Math.max(topN, 20) : Number(sharesRaw);
      if (!Number.isInteger(topN) || topN <= 0) {
        throw new Error("Usage: node index.js pair-universe <top_n> [max_symbols]");
      }
      if (!Number.isInteger(maxSymbols) || maxSymbols <= 0) {
        throw new Error("max_symbols must be a positive integer");
      }
      const payload = await runPairsUniverse(topN, maxSymbols, buildFunnelScanOptions(parseScanExtraArgs(arg5, arg6, arg7)));
      console.log("BACKTEST / RESEARCH ONLY");
      console.log("NOT FINANCIAL ADVICE");
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    if (cmd === "compare") {
      if (!symbol || !sharesRaw || !arg5) {
        throw new Error("Usage: node index.js compare <symbol> <start_date> <end_date>");
      }
      console.log("BACKTEST ONLY / PAPER TRADE ONLY");
      const result = compareStrategies(symbol, sharesRaw, arg5, getStrategyNames());
      emitReport(result, {
        outputMode: resolveSimOutputMode("compact"),
        compactFn: compactCompareResult,
        textSummary: buildCompareTextSummary(result)
      });
      return;
    }

    if (cmd === "compare-basket") {
      if (!symbol || !sharesRaw || !arg5) {
        throw new Error("Usage: node index.js compare-basket <s1,s2,...> <start_date> <end_date>");
      }
      const symbols = symbol.split(",").map((s) => s.trim()).filter(Boolean);
      console.log("BACKTEST ONLY / PAPER TRADE ONLY");
      const result = compareBasket(symbols, sharesRaw, arg5, getStrategyNames());
      emitReport(result, {
        outputMode: resolveSimOutputMode("compact"),
        compactFn: compactCompareBasketResult,
        textSummary: buildCompareTextSummary(result)
      });
      return;
    }

    if (cmd === "ml-alpha") {
      if (!symbol) {
        throw new Error(
          "Usage: node index.js ml-alpha <symbol> [start_date [end_date]] [summary|compact|full]\n" +
            "  Predicts future_return_5d via LightGBM regression (BACKTEST / RESEARCH ONLY)."
        );
      }
      let startRaw;
      let endRaw;
      let skipSentiment = false;
      let priceSemantics;
      let outputMode = resolveOutputMode({});
      const tokens = [sharesRaw, arg5, arg6, arg7, process.argv[8]].filter(
        (t) => t != null && String(t).trim() !== ""
      );
      for (const tok of tokens) {
        const raw = String(tok).trim();
        if (raw === "skip_sentiment") {
          skipSentiment = true;
          continue;
        }
        if (/^price_semantics=(raw|adjusted|total_return)$/.test(raw)) {
          priceSemantics = raw.split("=")[1];
          continue;
        }
        const mode = parseOutputToken(tok);
        if (mode) {
          outputMode = mode;
          continue;
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
          if (!startRaw) startRaw = raw.slice(0, 10);
          else if (!endRaw) endRaw = raw.slice(0, 10);
          else throw new Error(`ml-alpha: unexpected extra date token "${tok}"`);
          continue;
        }
        throw new Error(
          `ml-alpha: "${tok}" is not YYYY-MM-DD, output mode (summary|compact|full), or skip_sentiment`
        );
      }
      const dr = resolveAlphaResearchWindow(startRaw, endRaw);
      const { runMlAlphaEngine, compactMlAlphaOutput, buildMlAlphaTextSummary } = require("./research/ml_alpha_engine");
      const report = await runMlAlphaEngine(symbol, { dateRange: dr, skip_sentiment: skipSentiment, priceSemantics });
      if (!report.ok) {
        throw new Error(report.error || "ml alpha failed");
      }
      emitReport(report, {
        outputMode,
        banner: "BACKTEST / RESEARCH ONLY\nNOT FINANCIAL ADVICE",
        textSummary: buildMlAlphaTextSummary(report.prediction_report),
        compactFn: compactMlAlphaOutput
      });
      return;
    }

    if (cmd === "ml-alpha-portfolio") {
      if (!symbol) {
        throw new Error(
          "Usage: node index.js ml-alpha-portfolio <sym1,sym2,...> [start_date [end_date]] [equal|risk_parity|momentum] [summary|compact|full]\n" +
            "  Multi-symbol ML return forecast aggregation (BACKTEST / RESEARCH ONLY)."
        );
      }
      const symbols = symbol.split(",").map((s) => s.trim()).filter(Boolean);
      let startRaw;
      let endRaw;
      let allocation;
      let skipSentiment = false;
      let outputMode = resolveOutputMode({});
      const tokens = [sharesRaw, arg5, arg6, arg7, process.argv[8]].filter(
        (t) => t != null && String(t).trim() !== ""
      );
      for (const tok of tokens) {
        const raw = String(tok).trim();
        if (raw === "skip_sentiment") {
          skipSentiment = true;
          continue;
        }
        const mode = parseOutputToken(tok);
        if (mode) {
          outputMode = mode;
          continue;
        }
        if (["equal", "risk_parity", "momentum"].includes(raw)) {
          allocation = raw;
          continue;
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
          if (!startRaw) startRaw = raw.slice(0, 10);
          else if (!endRaw) endRaw = raw.slice(0, 10);
          else throw new Error(`ml-alpha-portfolio: unexpected extra date token "${tok}"`);
          continue;
        }
        throw new Error(
          `ml-alpha-portfolio: "${tok}" is not YYYY-MM-DD, allocation, output mode, or skip_sentiment`
        );
      }
      const dr = resolveAlphaResearchWindow(startRaw, endRaw);
      const {
        runMlAlphaPortfolio,
        compactMlAlphaPortfolioOutput,
        buildPortfolioSummary
      } = require("./research/ml_alpha_portfolio");
      const report = await runMlAlphaPortfolio(symbols, {
        dateRange: dr,
        skip_sentiment: skipSentiment,
        allocation
      });
      if (!report.ok) {
        throw new Error(report.error || "ml alpha portfolio failed");
      }
      emitReport(report, {
        outputMode,
        banner: "BACKTEST / RESEARCH ONLY\nNOT FINANCIAL ADVICE",
        textSummary: buildPortfolioSummary(report),
        compactFn: compactMlAlphaPortfolioOutput
      });
      return;
    }

    if (cmd === "alpha-research") {
      if (!symbol) {
        throw new Error(
          "Usage: node index.js alpha-research <symbol> [start_date [end_date]] [factor_style]\n" +
            "  factor_style: scanner|mtf|momentum20|momentum_vol|reversal5d (default scanner)\n" +
            "  Omit dates: end uses calendar today; both omitted uses default_lookback_calendar_days from config.alpha_research.\n" +
            "  With only start_date, end defaults to today. Set config alpha_research.auto_extend_end_to_latest true to bump a past explicit end_date to today."
        );
      }
      const FACTOR_STYLES = new Set(["scanner", "mtf", "momentum20", "momentum_vol", "reversal5d"]);
      let startRaw;
      let endRaw;
      let factorStyle = "scanner";
      let priceSemantics;
      let outputMode = resolveOutputMode({});
      const tokens = [sharesRaw, arg5, arg6, arg7, process.argv[8]].filter(
        (t) => t != null && String(t).trim() !== ""
      );
      for (const tok of tokens) {
        const mode = parseOutputToken(tok);
        if (mode) {
          outputMode = mode;
          continue;
        }
        const low = String(tok).toLowerCase().trim();
        if (/^price_semantics=(raw|adjusted|total_return)$/.test(low)) {
          priceSemantics = low.split("=")[1];
          continue;
        }
        if (FACTOR_STYLES.has(low)) {
          factorStyle = low;
          continue;
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(tok).trim())) {
          if (!startRaw) startRaw = String(tok).trim().slice(0, 10);
          else if (!endRaw) endRaw = String(tok).trim().slice(0, 10);
          else {
            throw new Error(`alpha-research: unexpected extra date token "${tok}"`);
          }
          continue;
        }
        throw new Error(
          `alpha-research: "${tok}" is not YYYY-MM-DD, factor_style (${[...FACTOR_STYLES].join("|")}), or output mode (summary|compact|full)`
        );
      }
      const dr = resolveAlphaResearchWindow(startRaw, endRaw);
      const { runAlphaResearchReport } = require("./research/alpha_research_runner");
      const report = await runAlphaResearchReport(symbol, {
        dateRange: dr,
        factorStyle,
        priceSemantics
      });
      if (!report.ok && !report.partial_result && !report.early_stop) {
        throw new Error(report.error || "alpha research failed");
      }
      emitReport(report, {
        outputMode,
        banner: "BACKTEST / RESEARCH ONLY\nNOT FINANCIAL ADVICE",
        textSummary: buildAlphaResearchTextSummary(report),
        compactFn: compactAlphaResearchReport
      });
      return;
    }

    if (cmd === "long-growth-portfolio") {
      let outputMode = resolveOutputMode({});
      let limit = 8;
      let source = "scan_top";
      let symbols = null;
      const tokens = [symbol, sharesRaw, arg5, arg6, arg7, process.argv[8]].filter(
        (t) => t != null && String(t).trim() !== ""
      );
      for (const tok of tokens) {
        const raw = String(tok).trim();
        const mode = parseOutputToken(raw);
        if (mode) {
          outputMode = mode;
          continue;
        }
        if (/^\d+$/.test(raw)) {
          limit = Math.max(1, Math.min(30, Number(raw)));
          continue;
        }
        if (raw === "scan_top") {
          source = "scan_top";
          continue;
        }
        if (raw.includes(",") || /^\d{6}(\.(SH|SZ))?$/i.test(raw)) {
          symbols = raw.split(",").map((s) => s.trim()).filter(Boolean);
          continue;
        }
        throw new Error(`long-growth-portfolio: unexpected token "${tok}"`);
      }
      const { runLongGrowthPortfolio, buildLongGrowthPortfolioTextSummary } = require("./long_growth_portfolio");
      const report = await runLongGrowthPortfolio({
        source,
        symbols,
        limit,
        holding_period: "6m_2y",
        theme: "tech_growth"
      });
      if (!report.ok) throw new Error(report.error || "long growth portfolio failed");
      emitReport(report, {
        outputMode,
        banner: "BACKTEST / RESEARCH ONLY\nNOT FINANCIAL ADVICE",
        textSummary: buildLongGrowthPortfolioTextSummary(report),
        compactFn: (payload) => ({
          ok: payload.ok,
          module: payload.module,
          holding_period: payload.holding_period,
          theme: payload.theme,
          portfolio_summary: payload.portfolio_summary,
          core_candidates: payload.core_candidates,
          satellite_candidates: payload.satellite_candidates,
          watchlist: payload.watchlist,
          reject_list: payload.reject_list,
          risk_summary: payload.risk_summary,
          not_financial_advice: payload.not_financial_advice
        })
      });
      return;
    }

    if (cmd === "signal") {
      if (!symbol) throw new Error("Symbol is required");
      const signal = getSignal(symbol);
      if (signal.source === "mock") {
        console.log("WARNING: using mock data, not real market data.");
      }
      console.log(JSON.stringify(signal, null, 2));
      return;
    }

    if (cmd === "pair-signal") {
      if (!symbol || !sharesRaw) throw new Error("Usage: node index.js pair-signal <symbol_a> <symbol_b>");
      const signal = buildPairsSignal(symbol, sharesRaw);
      console.log("BACKTEST / RESEARCH ONLY");
      console.log("NOT FINANCIAL ADVICE");
      console.log(JSON.stringify(signal, null, 2));
      return;
    }

    if (cmd === "mtf-signal") {
      if (!symbol) throw new Error("Symbol is required");
      const signal = buildMultiTimeframeSignal(symbol);
      console.log(buildMultiTimeframeTextSummary(signal));
      console.log("");
      console.log(JSON.stringify(signal, null, 2));
      return;
    }

    if (cmd === "sentiment") {
      if (!symbol) throw new Error("Symbol is required");
      const sentiment = await getSentiment(symbol, { from_scan: false, force_deepseek: true });
      console.log(buildSentimentTextSummary(sentiment));
      console.log("");
      console.log(JSON.stringify(sentiment, null, 2));
      return;
    }

    if (cmd === "post-market" || cmd === "daily-context") {
      const maxSymbols = symbol ? Number(symbol) : 30;
      const scanTopK = sharesRaw ? Number(sharesRaw) : 5;
      const pairsTopK = arg5 ? Number(arg5) : 10;
      const funnelExtra = parseScanExtraArgs(arg6, arg7);
      const packet = await buildDailyContextPacket({
        max_symbols: maxSymbols,
        scan_top_k: scanTopK,
        pairs_top_k: pairsTopK,
        ...buildFunnelScanOptions(funnelExtra)
      });
      console.log("BACKTEST / RESEARCH ONLY");
      console.log("NOT FINANCIAL ADVICE");
      console.log(`Daily context packet written: ${PACKET_PATH}`);
      console.log(JSON.stringify(packet, null, 2));
      return;
    }

    if (cmd === "correlation-matrix") {
      if (!symbol) throw new Error("Usage: node index.js correlation-matrix <sym1,sym2,...> [days]");
      const symbols = symbol.split(",").map((s) => s.trim()).filter(Boolean);
      const days = sharesRaw ? Number(sharesRaw) : 120;
      const result = computeCorrelationMatrix(symbols, days);
      console.log("BACKTEST / RESEARCH ONLY");
      console.log("NOT FINANCIAL ADVICE");
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exit(1);
      return;
    }

    if (cmd === "scan" || cmd === "scan-top") {
      const { flags, rest } = splitArgvFlags(process.argv.slice(3));
      let topN = null;
      let maxSymbols;
      let extraTokens;
      if (cmd === "scan-top") {
        const p1 = parseLeadingPositiveInteger(rest, 10);
        topN = p1.value;
        const p2 = parseOptionalPositiveInteger(p1.rest);
        maxSymbols = p2.value === undefined ? Math.max(topN, 20) : p2.value;
        extraTokens = p2.rest;
      } else {
        const p = parseOptionalPositiveInteger(rest);
        maxSymbols = p.value;
        extraTokens = p.rest;
      }
      const extra = parseScanExtraArgs(...extraTokens);
      if (flags.source) extra.source = flags.source;
      if (flags.depth) extra.depth = flags.depth;
      const detailLevel = extra.detailLevel || "compact";
      const { compactScanPayload, resolveScanOutputMode } = require("./scan_output_compact");
      const outputMode = resolveScanOutputMode({
        output_mode: extra.outputMode,
        debug: extra.debug
      });
      if (cmd === "scan-top" && (!Number.isInteger(topN) || topN <= 0)) {
        throw new Error("Usage: node index.js scan-top <positive_integer>");
      }
      if (maxSymbols !== undefined && (!Number.isInteger(maxSymbols) || maxSymbols <= 0)) {
        throw new Error("max_symbols must be a positive integer");
      }
      if (!["compact", "detailed"].includes(detailLevel)) {
        throw new Error("detail_level must be compact or detailed");
      }
      const scan = await runMarketScan({
        topN,
        maxSymbols,
        detailLevel,
        depth: extra.depth || flags.depth || undefined,
        scanMode: extra.scanMode || undefined,
        sortBy: extra.sortBy || undefined,
        source: extra.source || undefined,
        ...buildFunnelScanOptions(extra)
      });
      console.log(SCANNER_BANNER);
      console.log(SCANNER_ADVICE);
      if (scan.scan_report_text) {
        console.log(scan.scan_report_text);
      } else {
        console.log(
          `Scanned ${scan.summary.scanned} symbols, valid=${scan.summary.valid}, strong=${scan.summary.strong_count ?? 0}, watch=${scan.summary.watch_count ?? 0}, file=${scan.output_file}`
        );
      }
      console.log("");
      const outPayload =
        cmd === "scan-top" && outputMode === "compact"
          ? compactScanPayload(scan, { limit: topN, output_mode: "compact" })
          : scan;
      console.log(JSON.stringify(outPayload, null, 2));
      return;
    }

    if (cmd === "best-candidates") {
      const { flags, rest } = splitArgvFlags(process.argv.slice(3));
      const p1 = parseLeadingPositiveInteger(rest, 5);
      const topN = p1.value;
      const p2 = parseLeadingPositiveInteger(p1.rest, Math.max(topN, 20));
      const maxSymbols = p2.value;
      const p3 = parseOptionalPositiveInteger(p2.rest);
      const priceMax = p3.value !== undefined ? p3.value : null;
      if (!Number.isInteger(topN) || topN <= 0) {
        throw new Error("Usage: node index.js best-candidates <top_n> [max_symbols] [price_max]");
      }
      if (!Number.isInteger(maxSymbols) || maxSymbols <= 0) {
        throw new Error("max_symbols must be a positive integer");
      }
      if (priceMax !== null && (!Number.isFinite(priceMax) || priceMax <= 0)) {
        throw new Error("price_max must be a positive number when provided");
      }
      const extra = parseScanExtraArgs(...p3.rest);
      if (flags.source) extra.source = flags.source;
      if (flags.depth) extra.depth = flags.depth;
      const scan = await runMarketScan({
        topN,
        maxSymbols,
        detailLevel: "detailed",
        priceMax: Number.isFinite(priceMax) && priceMax > 0 ? priceMax : null,
        source: extra.source || undefined,
        ...buildFunnelScanOptions(extra)
      });
      const picks = (scan.recommendations || []).slice(0, topN);
      const { compactBestCandidatesPayload, resolveScanOutputMode } = require("./scan_output_compact");
      const bcMode = resolveScanOutputMode(extra);
      const textLines = [
        `${SCANNER_BANNER}`,
        `${SCANNER_ADVICE}`,
        `Best candidates (top ${topN}, scanned ${scan.summary.scanned}):`,
        ...(picks.length
          ? picks.flatMap((pick) => {
              const { formatWeightedScoreExplanation } = require("./market_scanner");
              const header = `- #${pick.rank} ${pick.symbol} ${pick.name} score=${pick.final_score} signal=${pick.signal}`;
              const explain = formatWeightedScoreExplanation(pick);
              return explain ? [header, ...explain.split("\n").slice(1).map((l) => `  ${l}`)] : [
                  header,
                  `  why=${(pick.why || []).join("; ")} | cautions=${(pick.cautions || []).join("; ") || "none"}`
                ];
            })
          : ["- No candidate yet; market conditions may be neutral under current rules."])
      ];
      console.log(textLines.join("\n"));
      console.log("");
      console.log(
        JSON.stringify(
          compactBestCandidatesPayload(
            {
              generated_at: scan.generated_at,
              summary: scan.summary,
              universe_meta: scan.universe_meta,
              market_regime: scan.market_regime,
              research_queue: scan.research_queue,
              recommendations: picks,
              strong_candidates: scan.strong_candidates,
              watch_candidates: scan.watch_candidates
            },
            { top_n: topN, output_mode: bcMode, debug: extra.debug }
          ),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "best-candidates-chat") {
      const { flags, rest } = splitArgvFlags(process.argv.slice(3));
      const p1 = parseLeadingPositiveInteger(rest, 3);
      const topN = p1.value;
      const p2 = parseLeadingPositiveInteger(p1.rest, Math.max(topN, 20));
      const maxSymbols = p2.value;
      const p3 = parseOptionalPositiveInteger(p2.rest);
      const priceMax = p3.value !== undefined ? p3.value : null;
      if (!Number.isInteger(topN) || topN <= 0) {
        throw new Error("Usage: node index.js best-candidates-chat <top_n> [max_symbols] [price_max]");
      }
      if (!Number.isInteger(maxSymbols) || maxSymbols <= 0) {
        throw new Error("max_symbols must be a positive integer");
      }
      if (priceMax !== null && (!Number.isFinite(priceMax) || priceMax <= 0)) {
        throw new Error("price_max must be a positive number when provided");
      }
      const extra = parseScanExtraArgs(...p3.rest);
      if (flags.source) extra.source = flags.source;
      if (flags.depth) extra.depth = flags.depth;
      const scan = await runMarketScan({
        topN,
        maxSymbols,
        detailLevel: "detailed",
        priceMax: Number.isFinite(priceMax) && priceMax > 0 ? priceMax : null,
        source: extra.source || undefined,
        ...buildFunnelScanOptions(extra)
      });
      const picks = (scan.recommendations || []).slice(0, topN);
      const lines = [
        "以下是近期研究扫描中排序靠前的标的（BACKTEST / RESEARCH ONLY，不构成投资建议）："
      ];
      if (!picks.length) {
        lines.push("当前没有满足条件的高质量候选，建议先观察市场动量与趋势是否转强。");
      } else {
        for (const pick of picks) {
          lines.push(formatChatCandidateSummary(pick));
        }
      }
      lines.push("说明：以上仅为研究排序与结构解读，不含买卖指令。");
      console.log(lines.join("\n"));
      console.log("");
      console.log(
        JSON.stringify(
          {
            banner: SCANNER_BANNER,
            advice: SCANNER_ADVICE,
            mode: "chat_friendly",
            generated_at: scan.generated_at,
            universe_meta: scan.universe_meta,
            recommendations: picks
          },
          null,
          2
        )
      );
      return;
    }

    if (cmd === "paper-buy" || cmd === "paper-sell") {
      if (!symbol) throw new Error("Symbol is required");
      const shares = parseShares(sharesRaw);
      const action = cmd === "paper-buy" ? "BUY" : "SELL";
      const result = executePaper(action, symbol, shares);
      console.log(result.banner);
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (cmd === "reconcile-positions") {
      const apply = String(symbol || "").toLowerCase() === "apply";
      const result = reconcilePaperFromLedger({ apply });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (cmd === "sync-positions") {
      if (!symbol) throw new Error("Usage: node index.js sync-positions '{\"positions\":[...],\"cash\":10000}'");
      const payload = JSON.parse(symbol);
      const result = syncPositions(payload);
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (cmd === "record-human-trade") {
      if (!symbol) {
        throw new Error(
          'Usage: node index.js record-human-trade \'{"symbol":"600519.SH","action":"BUY","shares":100,"price":1650.5,"date":"2026-05-28","note":"..."}\''
        );
      }
      const payload = JSON.parse(symbol);
      const { trade, ledger } = appendHumanTrade(payload);
      console.log(
        JSON.stringify(
          {
            ok: true,
            banner: "SIMULATION ONLY / ADVISORY ONLY",
            message: "Human trade recorded in structured ledger",
            ledger_path: HUMAN_LEDGER_PATH,
            trade,
            meta: ledger.meta,
            trade_count: ledger.trades.length
          },
          null,
          2
        )
      );
      return;
    }

    if (cmd === "human-ledger") {
      const filters = symbol ? JSON.parse(symbol) : {};
      const result = listHumanTrades(filters);
      console.log(
        JSON.stringify(
          {
            ok: true,
            banner: "SIMULATION ONLY / ADVISORY ONLY",
            ledger_path: HUMAN_LEDGER_PATH,
            meta: result.meta,
            total_in_ledger: result.total_in_ledger,
            trades: result.trades
          },
          null,
          2
        )
      );
      return;
    }

    if (cmd === "position-advice") {
      const payload = await buildPositionAdvice();
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    if (cmd === "journal") {
      console.log(JSON.stringify(readTrades(), null, 2));
      return;
    }

    if (cmd === "review") {
      const review = reviewStrategy();
      console.log(buildReviewTextSummary(review));
      console.log("");
      console.log(JSON.stringify(review, null, 2));
      return;
    }

    if (cmd === "agent-summary") {
      const summary = await buildAgentSummary();
      console.log(summary.text);
      console.log("");
      console.log(JSON.stringify(summary.json, null, 2));
      return;
    }

    if (cmd === "test-factor-lab") {
      const { spawnSync } = require("child_process");
      const path = require("path");
      const testFile = path.join(__dirname, "research/factor_lab/factor_lab.test.js");
      const result = spawnSync(process.execPath, ["--test", testFile], { stdio: "inherit" });
      process.exit(result.status === 0 ? 0 : 1);
    }

    if (cmd === "test-research") {
      const { spawnSync } = require("child_process");
      const path = require("path");
      const fs = require("fs");
      const researchDir = path.join(__dirname, "research");
      const testFiles = fs
        .readdirSync(researchDir)
        .filter((f) => f.endsWith(".test.js"))
        .map((f) => path.join(researchDir, f));
      testFiles.push(path.join(__dirname, "research/factor_lab/factor_lab.test.js"));
      testFiles.push(path.join(__dirname, "research/factor_lab/volume_price_features.test.js"));
      testFiles.push(path.join(__dirname, "research/robustness/robustness.test.js"));
      testFiles.push(path.join(__dirname, "strategies.test.js"));
      testFiles.push(path.join(__dirname, "multi_timeframe_signal.test.js"));
      testFiles.push(path.join(__dirname, "data_provider.test.js"));
      testFiles.push(path.join(__dirname, "daily_bar_cache.test.js"));
      testFiles.push(path.join(__dirname, "scanner_score_contract.test.js"));
      testFiles.push(path.join(__dirname, "scanner_position.test.js"));
      testFiles.push(path.join(__dirname, "research/alpha_research.test.js"));
      testFiles.push(path.join(__dirname, "framework_v39.test.js"));
      testFiles.push(path.join(__dirname, "scan_pipeline.test.js"));
      testFiles.push(path.join(__dirname, "tech_classifier.test.js"));
      testFiles.push(path.join(__dirname, "research/ml_alpha_engine.test.js"));
      testFiles.push(path.join(__dirname, "backtest.test.js"));
      testFiles.push(path.join(__dirname, "scanner_layers.test.js"));
      testFiles.push(path.join(__dirname, "scanner_tiers.test.js"));
      testFiles.push(path.join(__dirname, "research_queue.test.js"));
      testFiles.push(path.join(__dirname, "scan_output_compact.test.js"));
      testFiles.push(path.join(__dirname, "market_scanner.test.js"));
      testFiles.push(path.join(__dirname, "long_growth_portfolio.test.js"));
      testFiles.push(path.join(__dirname, "fundamentals_provider.test.js"));
      const result = spawnSync(process.execPath, ["--test", ...testFiles], { stdio: "inherit" });
      process.exit(result.status === 0 ? 0 : 1);
    }

    if (cmd === "research-validation") {
      const { runResearchValidation } = require("./research/research_validation_report");
      console.log(SCANNER_BANNER);
      console.log(SCANNER_ADVICE);
      const { report, outPath } = await runResearchValidation({ symbol: symbol || undefined });
      console.log(JSON.stringify({ ok: true, outPath, research_quality_score: report.research_quality_score }, null, 2));
      return;
    }

    if (cmd === "full-pipeline-check") {
      const { runFullPipelineCheck } = require("./full_pipeline_check");
      console.log(SCANNER_BANNER);
      console.log(SCANNER_ADVICE);
      const report = await runFullPipelineCheck();
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.ok ? 0 : 1);
    }

    if (cmd === "signal-review") {
      const { main: reviewMain } = require("./research/signal_review/cli");
      process.exit(reviewMain(process.argv.slice(3)));
    }

    if (cmd === "research-pipeline") {
      const result = await runResearchPipelineCli(process.argv.slice(3));
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    printUsage();
    process.exit(1);
  } catch (err) {
    console.error("BACKTEST / RESEARCH ONLY");
    console.error("NOT FINANCIAL ADVICE");
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("BACKTEST / RESEARCH ONLY");
  console.error("NOT FINANCIAL ADVICE");
  console.error(`Error: ${err && err.message ? err.message : err}`);
  process.exit(1);
});
