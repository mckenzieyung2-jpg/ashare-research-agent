#!/usr/bin/env node
const { spawnSync } = require("child_process");
const path = require("path");
const manifest = require("./openclaw.skill.json");
const { resolveAlphaResearchWindow } = require("./data_provider");

const SYMBOL_RE = /^[0-9]{6}\.(SH|SZ)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const { getStrategyNames } = require("./strategies");
const STRATEGIES = new Set(getStrategyNames());
const SCAN_MODES = new Set(["default", "momentum", "value", "breakout", "volume_price"]);
const SORT_BY = new Set(["final_score", "rank_score", "recent_return_5d", "volume_ratio", "volatility", "mode_score"]);
const PRE_SORT_BY = new Set(["pct_chg", "amount", "turnover", "composite"]);
const SOURCE_CLI = new Set(["tushare", "sina", "tencent", "eastmoney"]);
const DEPTH_CLI = new Set(["fast", "balanced", "full"]);
const DETAIL_LEVELS = new Set(["compact", "detailed"]);
const USE_CASES = new Set(["data", "signal", "scan", "backtest", "alpha_research", "mtf", "quote"]);
const OUTPUT_MODES = new Set(["summary", "compact", "full"]);
const PRICE_SEMANTICS = new Set(["raw", "adjusted", "total_return"]);

function optionalPriceSemantics(args) {
  if (args.price_semantics === undefined || args.price_semantics === null || String(args.price_semantics).trim() === "") return null;
  const value = String(args.price_semantics).trim().toLowerCase();
  if (!PRICE_SEMANTICS.has(value)) fail("price_semantics must be raw, adjusted, or total_return", { received: args.price_semantics });
  return value;
}

function fail(message, details = {}) {
  console.error(
    JSON.stringify(
      {
        ok: false,
        banner: "BACKTEST / RESEARCH ONLY",
        not_financial_advice: true,
        error: message,
        ...details
      },
      null,
      2
    )
  );
  process.exit(1);
}

function parseArgs() {
  const [, , toolName, rawJson = "{}"] = process.argv;
  if (!toolName) {
    fail("Tool name is required", {
      usage: manifest.entrypoint.usage,
      available_tools: manifest.tools.map((tool) => tool.name)
    });
  }

  let args;
  try {
    args = JSON.parse(rawJson);
  } catch (e) {
    fail("Arguments must be valid JSON", { parse_error: e.message });
  }

  if (!args || Array.isArray(args) || typeof args !== "object") {
    fail("Arguments JSON must be an object");
  }

  return { toolName, args };
}

function requireSymbol(args, key = "symbol") {
  const raw = args[key];
  let value = String(raw || "").toUpperCase().trim().replace(/\s/g, "");
  if (SYMBOL_RE.test(value)) return value;
  try {
    const { ensureExchangeSymbol } = require("./real_data");
    value = ensureExchangeSymbol(raw);
  } catch (e) {
    fail(`${key} must be 000000.SH / 000000.SZ or a 6-digit A-share code`, {
      received: args[key],
      detail: e.message || String(e)
    });
  }
  if (!SYMBOL_RE.test(value)) {
    fail(`${key} must match 000000.SH or 000000.SZ`, { received: args[key] });
  }
  return value;
}

function optionalSymbol(args, key = "symbol", fallback = "600519.SH") {
  if (args[key] === undefined || args[key] === null || args[key] === "") return fallback;
  return requireSymbol(args, key);
}

function requireDate(args, key) {
  const value = String(args[key] || "").trim();
  if (!DATE_RE.test(value)) {
    fail(`${key} must use YYYY-MM-DD format`, { received: args[key] });
  }
  return value;
}

function optionalPositiveNumberArg(args, key) {
  if (args[key] === undefined || args[key] === null || String(args[key]).trim() === "") return null;
  const n = Number(args[key]);
  if (!Number.isFinite(n) || n <= 0) {
    fail(`${key} must be a positive number`, { received: args[key] });
  }
  return String(n);
}

function requirePositiveInteger(args, key, options = {}) {
  const value = Number(args[key]);
  if (!Number.isInteger(value) || value < (options.minimum || 1)) {
    fail(`${key} must be a positive integer`, { received: args[key] });
  }
  if (options.multipleOf && value % options.multipleOf !== 0) {
    fail(`${key} must be a multiple of ${options.multipleOf}`, { received: args[key] });
  }
  if (options.maximum && value > options.maximum) {
    fail(`${key} must be <= ${options.maximum}`, { received: args[key] });
  }
  return String(value);
}

function requireSymbolList(args) {
  if (!Array.isArray(args.symbols) || args.symbols.length === 0) {
    fail("symbols must be a non-empty array");
  }
  const symbols = args.symbols.map((symbol) => {
    const u = String(symbol || "").toUpperCase().trim().replace(/\s/g, "");
    if (SYMBOL_RE.test(u)) return u;
    try {
      const { ensureExchangeSymbol } = require("./real_data");
      return ensureExchangeSymbol(symbol);
    } catch (e) {
      fail("Each symbol must match 000000.SH or 000000.SZ or be a valid 6-digit code", {
        invalid_symbols: [symbol],
        detail: e.message
      });
    }
  });
  return symbols.join(",");
}

function optionalSymbolListArg(args, key = "symbols") {
  const symbolsIn = args[key] || args.symbol;
  if (symbolsIn === undefined || symbolsIn === null || String(symbolsIn).trim() === "") return null;
  const list = Array.isArray(symbolsIn)
    ? symbolsIn.map(String)
    : String(symbolsIn)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  if (!list.length) return null;
  return list
    .map((symbol) => {
      const u = String(symbol || "").toUpperCase().trim().replace(/\s/g, "");
      if (SYMBOL_RE.test(u)) return u;
      try {
        const { ensureExchangeSymbol } = require("./real_data");
        return ensureExchangeSymbol(symbol);
      } catch (e) {
        fail("Each symbol must match 000000.SH or 000000.SZ or be a valid 6-digit code", {
          invalid_symbols: [symbol],
          detail: e.message
        });
      }
    })
    .join(",");
}

function requirePositions(args) {
  if (!Array.isArray(args.positions) || args.positions.length === 0) {
    fail("positions must be a non-empty array");
  }
  const normalized = [];
  for (const row of args.positions) {
    const symbol = requireSymbol(row, "symbol");
    const shares = Number(row.shares);
    const avgPrice = Number(row.avg_price);
    if (!Number.isInteger(shares) || shares <= 0) {
      fail("each position.shares must be a positive integer", { received: row });
    }
    if (!Number.isFinite(avgPrice) || avgPrice <= 0) {
      fail("each position.avg_price must be > 0", { received: row });
    }
    normalized.push({
      symbol,
      shares,
      avg_price: avgPrice,
      last_buy_date: row.last_buy_date || null
    });
  }
  return normalized;
}

function optionalScanMode(args) {
  if (args.scan_mode === undefined || args.scan_mode === null || String(args.scan_mode).trim() === "") {
    return null;
  }
  const mode = String(args.scan_mode).trim().toLowerCase();
  if (!SCAN_MODES.has(mode)) {
    fail("scan_mode must be one of: default, momentum, value, breakout, volume_price", { received: args.scan_mode });
  }
  return mode;
}

function optionalSortBy(args) {
  if (args.sort_by === undefined || args.sort_by === null || String(args.sort_by).trim() === "") {
    return null;
  }
  const sortBy = String(args.sort_by).trim().toLowerCase();
  if (!SORT_BY.has(sortBy)) {
    fail("sort_by must be one of: final_score, rank_score, recent_return_5d, volume_ratio, volatility, mode_score", {
      received: args.sort_by
    });
  }
  return sortBy;
}

function optionalPreSortBy(args) {
  if (args.pre_sort_by === undefined || args.pre_sort_by === null || String(args.pre_sort_by).trim() === "") {
    return null;
  }
  const preSortBy = String(args.pre_sort_by).trim().toLowerCase();
  if (!PRE_SORT_BY.has(preSortBy)) {
    fail("pre_sort_by must be one of: composite, pct_chg, amount, turnover", { received: args.pre_sort_by });
  }
  return preSortBy;
}

function optionalMinAmount(args) {
  if (args.min_amount === undefined || args.min_amount === null || String(args.min_amount).trim() === "") {
    return null;
  }
  const n = Number(args.min_amount);
  if (!Number.isFinite(n) || n < 0) {
    fail("min_amount must be a number >= 0", { received: args.min_amount });
  }
  return String(n);
}

function optionalMaxSymbolsPerSector(args) {
  if (args.max_symbols_per_sector === undefined || args.max_symbols_per_sector === null) return null;
  const n = Number(args.max_symbols_per_sector);
  if (!Number.isInteger(n) || n <= 0) {
    fail("max_symbols_per_sector must be a positive integer", { received: args.max_symbols_per_sector });
  }
  return String(n);
}

function optionalBooleanArg(args, key) {
  if (args[key] === undefined || args[key] === null || String(args[key]).trim() === "") return null;
  if (typeof args[key] === "boolean") return args[key];
  const v = String(args[key]).trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  fail(`${key} must be true or false`, { received: args[key] });
}

function optionalSourceArg(args) {
  if (args.source === undefined || args.source === null || String(args.source).trim() === "") return null;
  const v = String(args.source).trim().toLowerCase();
  if (!SOURCE_CLI.has(v)) {
    fail("source must be one of: tushare, sina, tencent, eastmoney", { received: args.source });
  }
  return v;
}

function optionalDepthArg(args) {
  const raw = args.depth ?? args.scanner_depth;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const v = String(raw).trim().toLowerCase();
  if (!DEPTH_CLI.has(v)) {
    fail("depth must be one of: fast, balanced, full", { received: raw });
  }
  return v;
}

function optionalPositiveIntegerArg(args, key) {
  if (args[key] === undefined || args[key] === null || String(args[key]).trim() === "") return null;
  const n = Number(args[key]);
  if (!Number.isInteger(n) || n <= 0) {
    fail(`${key} must be a positive integer`, { received: args[key] });
  }
  return String(n);
}

function appendFunnelArgs(cli, args) {
  const preSortBy = optionalPreSortBy(args);
  const minAmount = optionalMinAmount(args);
  const maxPerSector = optionalMaxSymbolsPerSector(args);
  const excludeTech = optionalBooleanArg(args, "exclude_tech_names");
  const requireVol = optionalBooleanArg(args, "require_volume_surprise");
  if (preSortBy) cli.push(preSortBy);
  if (minAmount !== null) cli.push(`min_amount=${minAmount}`);
  if (maxPerSector !== null) cli.push(`max_symbols_per_sector=${maxPerSector}`);
  if (excludeTech !== null) cli.push(`exclude_tech_names=${excludeTech}`);
  const techMode = optionalBooleanArg(args, "tech_mode");
  if (techMode !== null) cli.push(`tech_mode=${techMode}`);
  if (requireVol !== null) cli.push(`require_volume_surprise=${requireVol}`);
  const source = optionalSourceArg(args);
  if (source) cli.push(`source=${source}`);
  const depth = optionalDepthArg(args);
  if (depth) cli.push(`depth=${depth}`);
  const prePoolSize = optionalPositiveIntegerArg(args, "pre_pool_size");
  if (prePoolSize !== null) cli.push(`pre_pool_size=${prePoolSize}`);
  const deepScanSize = optionalPositiveIntegerArg(args, "deep_scan_size");
  if (deepScanSize !== null) cli.push(`deep_scan_size=${deepScanSize}`);
  const researchQueueLimit = optionalPositiveIntegerArg(args, "research_queue_limit");
  if (researchQueueLimit !== null) cli.push(`research_queue_limit=${researchQueueLimit}`);
  const outputMode = optionalScanOutputMode(args);
  if (outputMode === "full" || args.debug === true || args.debug === "true") {
    cli.push("output_mode=full");
  } else {
    cli.push("output_mode=compact");
  }
  if (args.debug === true || args.debug === "true") cli.push("debug=true");
}

function resolveDetailLevel(value, defaultLevel = "compact") {
  const detailLevel = value === undefined || value === null || String(value).trim() === ""
    ? defaultLevel
    : String(value).trim().toLowerCase();
  if (!DETAIL_LEVELS.has(detailLevel)) {
    fail("detail_level must be compact or detailed", { received: value });
  }
  return detailLevel;
}

function appendSimOutputMode(cli, args, fallback = "compact") {
  let mode = fallback;
  if (args.output_mode !== undefined && args.output_mode !== null && String(args.output_mode).trim() !== "") {
    mode = String(args.output_mode).trim().toLowerCase();
  }
  if (!OUTPUT_MODES.has(mode)) {
    fail("output_mode must be summary, compact, or full", { received: args.output_mode });
  }
  cli.push(`output_mode=${mode}`);
  return cli;
}

function optionalScanOutputMode(args) {
  if (args.debug === true || args.debug === "true" || args.debug === 1) return "full";
  if (args.output_mode === undefined || args.output_mode === null || String(args.output_mode).trim() === "") {
    return "compact";
  }
  const mode = String(args.output_mode).trim().toLowerCase();
  if (!new Set(["compact", "full"]).has(mode)) {
    fail("output_mode must be compact or full", { received: args.output_mode });
  }
  return mode;
}

function optionalUseCase(args, key = "use_case") {
  if (args[key] === undefined || args[key] === null || args[key] === "") return null;
  const useCase = String(args[key]).trim().toLowerCase();
  if (!USE_CASES.has(useCase)) {
    fail("use_case must be one of: data, signal, scan, backtest, alpha_research, mtf, quote", { received: args[key] });
  }
  return useCase;
}

function requireResearchId(args, key) {
  const value = String(args[key] || "").trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(value)) fail(`${key} must be a non-empty identifier`);
  return value;
}

function buildCliArgs(toolName, args) {
  switch (toolName) {
    case "data":
      return ["data"];
    case "data_health":
      return (() => {
        const cli = ["data-health", optionalSymbol(args)];
        const useCase = optionalUseCase(args);
        if (useCase) cli.push(useCase);
        return cli;
      })();
    case "signal":
      return ["signal", requireSymbol(args)];
    case "mtf_signal":
      return ["mtf-signal", requireSymbol(args)];
    case "pair_signal":
      return ["pair-signal", requireSymbol(args, "symbol_a"), requireSymbol(args, "symbol_b")];
    case "sentiment":
      return ["sentiment", requireSymbol(args)];
    case "quote":
      return ["quote", requireSymbol(args)];
    case "scan": {
      if (args.max_symbols === undefined && args.detail_level === undefined && args.pre_sort_by === undefined && args.min_amount === undefined) {
        return ["scan"];
      }
      const cli =
        args.max_symbols === undefined
          ? ["scan", "20", resolveDetailLevel(args.detail_level)]
          : [
              "scan",
              requirePositiveInteger(args, "max_symbols", { maximum: 200 }),
              resolveDetailLevel(args.detail_level)
            ];
      appendFunnelArgs(cli, args);
      return cli;
    }
    case "scan_top": {
      const defaultLimit = 5;
      const cli = [
        "scan-top",
        requirePositiveInteger({ limit: args.limit === undefined ? defaultLimit : args.limit }, "limit", { maximum: 100 }),
        requirePositiveInteger(
          { max_symbols: args.max_symbols === undefined ? Math.max(Number(args.limit || defaultLimit), 20) : args.max_symbols },
          "max_symbols",
          { maximum: 200 }
        ),
        resolveDetailLevel(args.detail_level, "compact")
      ];
      const scanMode = optionalScanMode(args);
      const sortBy = optionalSortBy(args);
      if (scanMode) cli.push(scanMode);
      if (sortBy) cli.push(sortBy);
      appendFunnelArgs(cli, args);
      return cli;
    }
    case "best_candidates": {
      const cli = [
        "best-candidates",
        requirePositiveInteger({ top_n: args.top_n === undefined ? 5 : args.top_n }, "top_n", { maximum: 50 }),
        requirePositiveInteger(
          { max_symbols: args.max_symbols === undefined ? Math.max(Number(args.top_n || 5), 20) : args.max_symbols },
          "max_symbols",
          { maximum: 200 }
        )
      ];
      const pm = optionalPositiveNumberArg(args, "price_max");
      if (pm) cli.push(pm);
      appendFunnelArgs(cli, args);
      return cli;
    }
    case "best_candidates_chat": {
      const cli = [
        "best-candidates-chat",
        requirePositiveInteger({ top_n: args.top_n === undefined ? 3 : args.top_n }, "top_n", { maximum: 20 }),
        requirePositiveInteger(
          { max_symbols: args.max_symbols === undefined ? Math.max(Number(args.top_n || 3), 20) : args.max_symbols },
          "max_symbols",
          { maximum: 200 }
        )
      ];
      const pm = optionalPositiveNumberArg(args, "price_max");
      if (pm) cli.push(pm);
      appendFunnelArgs(cli, args);
      return cli;
    }
    case "paper_buy":
      return ["paper-buy", requireSymbol(args), requirePositiveInteger(args, "shares", { minimum: 100, multipleOf: 100 })];
    case "paper_sell":
      return ["paper-sell", requireSymbol(args), requirePositiveInteger(args, "shares")];
    case "sync_positions": {
      const positions = requirePositions(args);
      const payload = {
        positions
      };
      if (args.cash !== undefined) payload.cash = Number(args.cash);
      return ["sync-positions", JSON.stringify(payload)];
    }
    case "record_human_trade": {
      const payload = {
        symbol: requireSymbol(args),
        action: String(args.action || "").toUpperCase().trim(),
        shares: requirePositiveInteger(args, "shares", { minimum: 100, multipleOf: 100 }),
        price: Number(args.price)
      };
      if (!Number.isFinite(payload.price) || payload.price <= 0) {
        fail("price must be a positive number");
      }
      if (payload.action !== "BUY" && payload.action !== "SELL") {
        fail("action must be BUY or SELL", { received: args.action });
      }
      if (args.date !== undefined && args.date !== null && String(args.date).trim() !== "") {
        const d = String(args.date).trim();
        if (!DATE_RE.test(d)) fail("date must be YYYY-MM-DD", { received: args.date });
        payload.date = d;
      }
      if (args.timestamp !== undefined && args.timestamp !== null) {
        payload.timestamp = requirePositiveInteger({ timestamp: args.timestamp }, "timestamp");
      }
      if (args.note !== undefined && args.note !== null && String(args.note).trim() !== "") {
        payload.note = String(args.note).trim();
      }
      if (args.scanner_snapshot !== undefined && args.scanner_snapshot !== null) {
        if (typeof args.scanner_snapshot !== "object" || Array.isArray(args.scanner_snapshot)) {
          fail("scanner_snapshot must be an object");
        }
        payload.scanner_snapshot = args.scanner_snapshot;
      }
      return ["record-human-trade", JSON.stringify(payload)];
    }
    case "human_ledger": {
      const payload = {};
      if (args.symbol !== undefined && args.symbol !== null && String(args.symbol).trim() !== "") {
        payload.symbol = requireSymbol(args);
      }
      if (args.date_from !== undefined && args.date_from !== null && String(args.date_from).trim() !== "") {
        const d = String(args.date_from).trim();
        if (!DATE_RE.test(d)) fail("date_from must be YYYY-MM-DD", { received: args.date_from });
        payload.date_from = d;
      }
      if (args.date_to !== undefined && args.date_to !== null && String(args.date_to).trim() !== "") {
        const d = String(args.date_to).trim();
        if (!DATE_RE.test(d)) fail("date_to must be YYYY-MM-DD", { received: args.date_to });
        payload.date_to = d;
      }
      if (args.limit !== undefined && args.limit !== null) {
        payload.limit = requirePositiveInteger(args, "limit", { maximum: 1000 });
      }
      return ["human-ledger", JSON.stringify(payload)];
    }
    case "position_advice":
      return ["position-advice"];
    case "journal":
      return ["journal"];
    case "review":
      return ["review"];
    case "agent_summary":
      return ["agent-summary"];
    case "backtest": {
      const strategy = args.strategy === undefined ? "ema_macd_vol" : String(args.strategy);
      if (!STRATEGIES.has(strategy)) {
        fail("strategy is not registered", { received: args.strategy, allowed: Array.from(STRATEGIES) });
      }
      const parameterOptions = {};
      const priceSemantics = optionalPriceSemantics(args);
      if (priceSemantics) parameterOptions.priceSemantics = priceSemantics;
      if (args.parameter_set_id) parameterOptions.parameterSetId = String(args.parameter_set_id);
      if (args.allow_experimental === true) parameterOptions.allowExperimental = true;
      if (args.parameters !== undefined) {
        if (!args.parameters || Array.isArray(args.parameters) || typeof args.parameters !== "object") {
          fail("parameters must be an object", { received: args.parameters });
        }
        parameterOptions.strategyParameters = args.parameters;
      }
      if (args.decision_trace === false) parameterOptions.decisionTrace = false;
      if (args.save_decision_trace === false) parameterOptions.saveDecisionTrace = false;
      if (args.strategy_route_decision !== undefined) {
        if (!args.strategy_route_decision || Array.isArray(args.strategy_route_decision)
            || typeof args.strategy_route_decision !== "object") {
          fail("strategy_route_decision must be an object", { received: args.strategy_route_decision });
        }
        if (args.strategy_route_decision.shadow_only !== true
            || args.strategy_route_decision.autonomous_execution_allowed === true) {
          fail("strategy_route_decision must remain shadow-only");
        }
        parameterOptions.strategyRouteDecision = args.strategy_route_decision;
      }
      return appendSimOutputMode([
        "backtest",
        requireSymbol(args),
        requireDate(args, "start_date"),
        requireDate(args, "end_date"),
        strategy,
        JSON.stringify(parameterOptions)
      ], args);
    }
    case "parameter_optimize": {
      const strategy = args.strategy === undefined ? "multi_factor" : String(args.strategy);
      if (!STRATEGIES.has(strategy)) fail("strategy is not registered", { received: args.strategy });
      const optimizerOptions = {};
      const priceSemantics = optionalPriceSemantics(args);
      if (priceSemantics) optimizerOptions.priceSemantics = priceSemantics;
      for (const key of [
        "train_days", "test_days", "step_days", "embargo_days", "purge_days",
        "outer_holdout_days", "max_label_forward_horizon", "minimum_oos_trades",
        "minimum_inner_oos_trades", "minimum_outer_holdout_trades",
        "minimum_trades_per_fold"
      ]) {
        if (args[key] !== undefined) optimizerOptions[key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = Number(requirePositiveInteger(args, key));
      }
      if (args.minimum_active_fold_ratio !== undefined) {
        const ratio = Number(args.minimum_active_fold_ratio);
        if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
          fail("minimum_active_fold_ratio must be within (0, 1]", { received: args.minimum_active_fold_ratio });
        }
        optimizerOptions.minimumActiveFoldRatio = ratio;
      }
      if (args.search_space !== undefined) {
        if (!args.search_space || Array.isArray(args.search_space) || typeof args.search_space !== "object") {
          fail("search_space must be an object", { received: args.search_space });
        }
        optimizerOptions.searchSpace = args.search_space;
      }
      optimizerOptions.persistCandidate = args.persist_candidate !== false;
      return [
        "parameter-optimize",
        requireSymbol(args),
        requireDate(args, "start_date"),
        requireDate(args, "end_date"),
        strategy,
        JSON.stringify(optimizerOptions)
      ];
    }
    case "pit_universe": {
      const cli = ["pit-universe", requireDate(args, "as_of")];
      if (args.refresh === true) cli.push("refresh");
      return cli;
    }
    case "pair_backtest":
      return appendSimOutputMode([
        "pair-backtest",
        requireSymbol(args, "symbol_a"),
        requireSymbol(args, "symbol_b"),
        requireDate(args, "start_date"),
        requireDate(args, "end_date")
      ], args);
    case "pair_universe": {
      const cli = [
        "pair-universe",
        requirePositiveInteger({ top_n: args.top_n === undefined ? 10 : args.top_n }, "top_n", { maximum: 100 }),
        requirePositiveInteger(
          { max_symbols: args.max_symbols === undefined ? Math.max(Number(args.top_n || 10), 20) : args.max_symbols },
          "max_symbols",
          { maximum: 200 }
        )
      ];
      appendFunnelArgs(cli, args);
      return cli;
    }
    case "compare":
      return appendSimOutputMode(
        ["compare", requireSymbol(args), requireDate(args, "start_date"), requireDate(args, "end_date")], args
      );
    case "compare_basket":
      return appendSimOutputMode(
        ["compare-basket", requireSymbolList(args), requireDate(args, "start_date"), requireDate(args, "end_date")], args
      );
    case "correlation_matrix": {
      const days = args.days === undefined ? "120" : requirePositiveInteger({ days: args.days }, "days", { maximum: 500 });
      return ["correlation-matrix", requireSymbolList(args), days];
    }
    case "daily_post_market": {
      const cli = [
        "post-market",
        args.max_symbols != null
          ? requirePositiveInteger(args, "max_symbols", { maximum: 200 })
          : "30",
        args.scan_top_k != null ? requirePositiveInteger(args, "scan_top_k", { maximum: 50 }) : "5",
        args.pairs_top_k != null ? requirePositiveInteger(args, "pairs_top_k", { maximum: 50 }) : "10"
      ];
      appendFunnelArgs(cli, args);
      return cli;
    }
    case "ml_alpha_portfolio": {
      const symbolsIn = args.symbols || args.symbol;
      let symList = [];
      if (Array.isArray(symbolsIn)) symList = symbolsIn.map(String);
      else if (symbolsIn != null && String(symbolsIn).trim() !== "") {
        symList = String(symbolsIn)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }
      if (!symList.length) fail("symbols required (array or comma-separated string)", { received: symbolsIn });
      const startIn =
        args.start_date == null || String(args.start_date).trim() === "" ? undefined : args.start_date;
      const endIn = args.end_date == null || String(args.end_date).trim() === "" ? undefined : args.end_date;
      const cli = ["ml-alpha-portfolio", symList.join(",")];
      if (startIn) cli.push(String(startIn).trim().slice(0, 10));
      if (endIn) cli.push(String(endIn).trim().slice(0, 10));
      if (args.allocation) cli.push(String(args.allocation).trim());
      if (args.output_mode !== undefined && args.output_mode !== null && String(args.output_mode).trim() !== "") {
        const mode = String(args.output_mode).trim().toLowerCase();
        if (!OUTPUT_MODES.has(mode)) {
          fail("output_mode must be summary, compact, or full", { received: args.output_mode });
        }
        cli.push(mode);
      }
      if (args.skip_sentiment === true) cli.push("skip_sentiment");
      return cli;
    }
    case "ml_alpha": {
      const sym = requireSymbol(args);
      const startIn =
        args.start_date == null || String(args.start_date).trim() === "" ? undefined : args.start_date;
      const endIn = args.end_date == null || String(args.end_date).trim() === "" ? undefined : args.end_date;
      const cli = ["ml-alpha", sym];
      if (startIn) cli.push(String(startIn).trim().slice(0, 10));
      if (endIn) cli.push(String(endIn).trim().slice(0, 10));
      if (args.output_mode !== undefined && args.output_mode !== null && String(args.output_mode).trim() !== "") {
        const mode = String(args.output_mode).trim().toLowerCase();
        if (!OUTPUT_MODES.has(mode)) {
          fail("output_mode must be summary, compact, or full", { received: args.output_mode });
        }
        cli.push(mode);
      }
      if (args.skip_sentiment === true) cli.push("skip_sentiment");
      const priceSemantics = optionalPriceSemantics(args);
      if (priceSemantics) cli.push(`price_semantics=${priceSemantics}`);
      return cli;
    }
    case "alpha_research": {
      const sym = requireSymbol(args);
      const startIn =
        args.start_date == null || String(args.start_date).trim() === "" ? undefined : args.start_date;
      const endIn = args.end_date == null || String(args.end_date).trim() === "" ? undefined : args.end_date;
      let w;
      try {
        w = resolveAlphaResearchWindow(startIn, endIn);
      } catch (e) {
        fail(e.message || String(e));
      }
      const cli = ["alpha-research", sym];
      if (startIn) cli.push(String(startIn).trim().slice(0, 10));
      if (endIn) cli.push(String(endIn).trim().slice(0, 10));
      if (args.factor_style !== undefined && args.factor_style !== null && String(args.factor_style).trim() !== "") {
        cli.push(String(args.factor_style).trim());
      }
      if (args.output_mode !== undefined && args.output_mode !== null && String(args.output_mode).trim() !== "") {
        const mode = String(args.output_mode).trim().toLowerCase();
        if (!OUTPUT_MODES.has(mode)) {
          fail("output_mode must be summary, compact, or full", { received: args.output_mode });
        }
        cli.push(mode);
      }
      const priceSemantics = optionalPriceSemantics(args);
      if (priceSemantics) cli.push(`price_semantics=${priceSemantics}`);
      return cli;
    }
    case "long_growth_portfolio": {
      const cli = ["long-growth-portfolio"];
      const symbols = optionalSymbolListArg(args);
      if (symbols) {
        cli.push(symbols);
      } else {
        const source = String(args.source || "scan_top").trim().toLowerCase();
        if (source !== "scan_top") {
          fail('source must be "scan_top" when symbols are not provided', { received: args.source });
        }
        cli.push("scan_top");
      }
      cli.push(requirePositiveInteger({ limit: args.limit === undefined ? 8 : args.limit }, "limit", { maximum: 30 }));
      if (args.output_mode !== undefined && args.output_mode !== null && String(args.output_mode).trim() !== "") {
        const mode = String(args.output_mode).trim().toLowerCase();
        if (!OUTPUT_MODES.has(mode)) {
          fail("output_mode must be summary, compact, or full", { received: args.output_mode });
        }
        cli.push(mode);
      } else {
        cli.push("compact");
      }
      return cli;
    }
    case "reconcile_positions": {
      const apply = optionalBooleanArg(args, "apply");
      return apply === true ? ["reconcile-positions", "apply"] : ["reconcile-positions"];
    }
    case "full_pipeline_check":
      return ["full-pipeline-check"];
    case "research_pipeline_register":
      if (!String(args.title || "").trim()) fail("title is required");
      return ["research-pipeline", "register", JSON.stringify({ title: args.title, family: args.family || "general" })];
    case "research_pipeline_list":
      return ["research-pipeline", "list"];
    case "research_pipeline_run": {
      const cli = ["research-pipeline", "run", requireResearchId(args, "hypothesis_id"), optionalSymbolListArg(args) || requireSymbol(args)];
      if (args.start_date) cli.push(requireDate(args, "start_date"));
      if (args.end_date) cli.push(requireDate(args, "end_date"));
      return cli;
    }
    case "research_pipeline_promote": return ["research-pipeline", "promote", requireResearchId(args, "hypothesis_id"), requireResearchId(args, "experiment_id")];
    case "research_pipeline_experiments": return ["research-pipeline", "experiments", requireResearchId(args, "hypothesis_id")];
    case "research_pipeline_snapshot": return ["research-pipeline", "snapshot", requireResearchId(args, "snapshot_id")];
    case "research_pipeline_review": {
      const action = String(args.action || "review").trim().toLowerCase();
      if (!["review", "seal", "settle", "evaluate", "memory"].includes(action)) fail("invalid research review action", { received: action });
      if (action === "seal" && args.confirm !== true) fail("sealing requires confirm=true from an explicit human action");
      const targetKey = args.decision_id ? "decision_id" : "hypothesis_id";
      const target = requireResearchId(args, targetKey);
      if (action === "review") return ["research-pipeline", "review", target];
      const request = { action };
      if (targetKey === "hypothesis_id") request.hypothesis_id = target;
      for (const key of ["experiment_id", "decision_id", "as_of", "benchmark", "horizon_trading_days", "known_at", "reflection", "confirm", "committee_summary"]) {
        if (args[key] !== undefined) request[key] = args[key];
      }
      return ["research-pipeline", "review", target, JSON.stringify(request)];
    }
    case "research_pipeline_incubate": return ["research-pipeline", "incubate", requireResearchId(args, "hypothesis_id"), requireResearchId(args, "experiment_id")];
    case "research_pipeline_incubation_review": return ["research-pipeline", "incubation-review", requireResearchId(args, "hypothesis_id"), ...(args.apply_retire === true ? ["--apply-retire"] : [])];
    case "research_pipeline_decay_review": return ["research-pipeline", "decay-review", requireResearchId(args, "hypothesis_id"), ...(args.apply_retire === true ? ["--apply-retire"] : [])];
    case "research_pipeline_retire": return ["research-pipeline", "retire", requireResearchId(args, "hypothesis_id"), String(args.reason || "manual_retire")];
    case "signal_review": {
      const action = String(args.action || "validate").trim().toLowerCase();
      if (!["validate", "render", "batch"].includes(action)) {
        fail("signal_review action must be validate, render, or batch", { received: args.action });
      }
      const cli = ["signal-review", action];
      if (args.input != null && String(args.input).trim() !== "") cli.push("--input", String(args.input));
      if (args.as_of != null && String(args.as_of).trim() !== "") cli.push("--as-of", String(args.as_of));
      if (args.mode != null && String(args.mode).trim() !== "") {
        const mode = String(args.mode).trim();
        if (!["review", "as-known"].includes(mode)) fail("signal_review mode must be review or as-known", { received: args.mode });
        cli.push("--mode", mode);
      }
      if (args.out != null && String(args.out).trim() !== "") cli.push("--out", String(args.out));
      if (args.session != null && String(args.session).trim() !== "") cli.push("--session", requireDate(args, "session"));
      if (args.signal != null && String(args.signal).trim() !== "") cli.push("--signal", String(args.signal));
      if (args.journal === true) cli.push("--journal");
      return cli;
    }
    default:
      fail("Unknown tool name", {
        received: toolName,
        available_tools: manifest.tools.map((tool) => tool.name)
      });
  }
}

const { buildWrapperScanResponse, parseScanJsonFromStdout } = require("./scan_output_compact");

function parseCommandJsonOutput(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    // index.js may print a research banner before its JSON payload.
  }
  const candidates = [];
  const lineStartObject = /^\s*\{/gm;
  let match;
  while ((match = lineStartObject.exec(text)) !== null) {
    candidates.push(match.index + match[0].indexOf("{"));
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(text.slice(candidates[i]));
    } catch (_) {
      // Keep walking backwards past warning objects until the full payload parses.
    }
  }
  return null;
}

function compactPitUniverseResult(result, limit = 100) {
  if (!result || typeof result !== "object" || !Array.isArray(result.members)) return result;
  const boundedLimit = Number.isInteger(limit) && limit > 0 ? limit : 100;
  const totalMembers = result.members.length;
  const memberCount = Number.isInteger(result.member_count) ? result.member_count : totalMembers;
  const members = result.members.slice(0, boundedLimit);
  return {
    ...result,
    member_count: memberCount,
    members,
    members_returned: members.length,
    members_truncated: totalMembers > members.length
  };
}

function main() {
  const { toolName, args } = parseArgs();
  const tool = manifest.tools.find((item) => item.name === toolName);
  if (!tool) {
    fail("Tool is not declared in manifest", {
      received: toolName,
      available_tools: manifest.tools.map((item) => item.name)
    });
  }

  if (toolName === "worldlens_context") {
    const { fetchDecisionContext } = require("./worldlens_adapter");
    const date = args.date == null || args.date === "" ? undefined : requireDate(args, "date");
    const symbol = args.symbol == null || args.symbol === "" ? null : requireSymbol(args);
    const outputMode = args.output_mode == null ? "compact" : String(args.output_mode).toLowerCase();
    if (!["compact", "full"].includes(outputMode)) fail("output_mode must be compact or full");
    const result = fetchDecisionContext({ date, symbol, industry: args.industry || null, output_mode: outputMode });
    console.log(JSON.stringify({
      ok: true, tool: toolName, command: tool.command, safety: tool.safety,
      banner: "BACKTEST / RESEARCH ONLY", not_financial_advice: true,
      timed_out: false, exit_code: 0, result
    }, null, 2));
    return;
  }

  const cliArgs = buildCliArgs(toolName, args);
  const longTools = new Set([
    "scan",
    "scan_top",
    "best_candidates",
    "best_candidates_chat",
    "alpha_research",
    "ml_alpha",
    "ml_alpha_portfolio",
    "long_growth_portfolio",
    "correlation_matrix",
    "daily_post_market",
    "full_pipeline_check",
    "parameter_optimize"
  ]);
  const timeoutMs = longTools.has(toolName) ? 300000 : toolName === "quote" ? 45000 : 90000;

  const result = spawnSync(process.execPath, [path.join(__dirname, "index.js"), ...cliArgs], {
    cwd: __dirname,
    encoding: "utf8",
    timeout: timeoutMs
  });

  const timedOut = result.error && result.error.code === "ETIMEDOUT";
  const scanTools = new Set(["scan_top", "best_candidates"]);

  if (scanTools.has(toolName)) {
    const parsed = parseScanJsonFromStdout(result.stdout);
    const payload = buildWrapperScanResponse(toolName, args, result, parsed);
    payload.command = tool.command;
    payload.safety = tool.safety;
    console.log(JSON.stringify(payload, null, 2));
    process.exitCode = payload.ok ? 0 : 1;
    return;
  }

  const payload = {
    ok: result.status === 0 && !timedOut,
    tool: toolName,
    command: tool.command,
    safety: tool.safety,
    banner: "BACKTEST / RESEARCH ONLY",
    not_financial_advice: true,
    timed_out: timedOut,
    exit_code: result.status,
    stdout: result.stdout,
    stderr: result.stderr
  };
  const parsedResult = parseCommandJsonOutput(result.stdout);
  if (parsedResult && typeof parsedResult === "object") {
    payload.result = toolName === "pit_universe"
      ? compactPitUniverseResult(parsedResult)
      : parsedResult;
    payload.stdout_chars = String(result.stdout || "").length;
    if (!toolName.startsWith("research_pipeline_")) {
      payload.stdout_omitted = true;
      delete payload.stdout;
    }
  }
  if (timedOut) {
    payload.ok = false;
    payload.error = "timeout";
    payload.error_detail = result.error?.message || "command timed out";
  }

  console.log(JSON.stringify(payload, null, 2));
  process.exitCode = result.status === null ? 1 : result.status;
}

if (require.main === module) main();

module.exports = { buildCliArgs, compactPitUniverseResult, parseCommandJsonOutput };
