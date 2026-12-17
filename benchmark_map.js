/**
 * Maps an A-share symbol to the index it should be measured against.
 *
 * Board comes from the code prefix, which is exact. Cap tier inside the main
 * board comes from float market cap, which is often missing — so the result
 * always carries a confidence and a reason instead of pretending the mapping
 * was certain.
 */
const config = require("./config.json");
const { describeIndex } = require("./index_provider");

const CSI300 = "000300.SH";
const CSI500 = "000905.SH";
const CSI1000 = "000852.SH";
const CHINEXT = "399006.SZ";
const STAR50 = "000688.SH";

const DEFAULT_CAP_THRESHOLDS = {
  large_cap_min_cny: 5e10,
  mid_cap_min_cny: 1e10
};

const BOARD_BY_PREFIX = [
  { prefixes: ["688", "689"], board: "star" },
  { prefixes: ["300", "301"], board: "chinext" },
  { prefixes: ["002", "003"], board: "sz_sme" },
  { prefixes: ["600", "601", "603", "605"], board: "sh_main" },
  { prefixes: ["000", "001"], board: "sz_main" }
];

function capThresholds() {
  const cfg = (config.index_data && config.index_data.main_board_cap_thresholds) || {};
  return {
    large_cap_min_cny: Number(cfg.large_cap_min_cny ?? DEFAULT_CAP_THRESHOLDS.large_cap_min_cny),
    mid_cap_min_cny: Number(cfg.mid_cap_min_cny ?? DEFAULT_CAP_THRESHOLDS.mid_cap_min_cny)
  };
}

function plainCode(symbol) {
  return String(symbol || "").trim().toUpperCase().split(".")[0];
}

function resolveBoard(symbol) {
  const code = plainCode(symbol);
  if (!/^\d{6}$/.test(code)) return null;
  const prefix = code.slice(0, 3);
  const hit = BOARD_BY_PREFIX.find((row) => row.prefixes.includes(prefix));
  return hit ? hit.board : null;
}

function floatMarketCap(meta = {}) {
  const value = Number(meta.float_market_cap);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function describe(benchmarkSymbol) {
  const info = describeIndex(benchmarkSymbol);
  return {
    benchmark_symbol: benchmarkSymbol,
    benchmark_name: info?.name || benchmarkSymbol
  };
}

function mainBoardBenchmark(cap) {
  const thresholds = capThresholds();
  if (cap == null) {
    return {
      ...describe(CSI300),
      benchmark_cap_tier: "large",
      benchmark_confidence: "low",
      benchmark_reason: "main_board_float_market_cap_unavailable"
    };
  }
  if (cap >= thresholds.large_cap_min_cny) {
    return {
      ...describe(CSI300),
      benchmark_cap_tier: "large",
      benchmark_confidence: "high",
      benchmark_reason: "main_board_large_cap"
    };
  }
  if (cap >= thresholds.mid_cap_min_cny) {
    return {
      ...describe(CSI500),
      benchmark_cap_tier: "mid",
      benchmark_confidence: "high",
      benchmark_reason: "main_board_mid_cap"
    };
  }
  return {
    ...describe(CSI1000),
    benchmark_cap_tier: "small",
    benchmark_confidence: "high",
    benchmark_reason: "main_board_small_cap"
  };
}

function smeBenchmark(cap) {
  const thresholds = capThresholds();
  if (cap != null && cap >= thresholds.large_cap_min_cny) {
    return {
      ...describe(CSI300),
      benchmark_cap_tier: "large",
      benchmark_confidence: "high",
      benchmark_reason: "sz_sme_prefix_large_cap"
    };
  }
  if (cap != null && cap < thresholds.mid_cap_min_cny) {
    return {
      ...describe(CSI1000),
      benchmark_cap_tier: "small",
      benchmark_confidence: "high",
      benchmark_reason: "sz_sme_prefix_small_cap"
    };
  }
  return {
    ...describe(CSI500),
    benchmark_cap_tier: "mid",
    benchmark_confidence: cap == null ? "medium" : "high",
    benchmark_reason: cap == null ? "sz_sme_prefix_cap_unavailable" : "sz_sme_prefix_mid_cap"
  };
}

/**
 * @param {string} symbol e.g. "600519.SH"
 * @param {object} meta   symbol metadata; only `float_market_cap` (CNY) is used
 */
function resolveBenchmarkForSymbol(symbol, meta = {}) {
  const board = resolveBoard(symbol);
  const cap = floatMarketCap(meta);
  const base = { symbol: String(symbol || "").toUpperCase(), board, float_market_cap: cap };

  if (board === "star") {
    return {
      ...base,
      ...describe(STAR50),
      benchmark_cap_tier: "growth",
      benchmark_confidence: "high",
      benchmark_reason: "star_board_prefix"
    };
  }
  if (board === "chinext") {
    return {
      ...base,
      ...describe(CHINEXT),
      benchmark_cap_tier: "growth",
      benchmark_confidence: "high",
      benchmark_reason: "chinext_board_prefix"
    };
  }
  if (board === "sz_sme") {
    return { ...base, ...smeBenchmark(cap) };
  }
  if (board === "sh_main" || board === "sz_main") {
    return { ...base, ...mainBoardBenchmark(cap) };
  }
  return {
    ...base,
    board: null,
    ...describe(CSI300),
    benchmark_cap_tier: "large",
    benchmark_confidence: "low",
    benchmark_reason: "unrecognised_symbol_prefix"
  };
}

function resolveBenchmarkSymbols(symbols = [], metaBySymbol = new Map()) {
  const out = new Set();
  for (const symbol of symbols) {
    const meta = metaBySymbol instanceof Map ? metaBySymbol.get(symbol) : metaBySymbol?.[symbol];
    out.add(resolveBenchmarkForSymbol(symbol, meta || {}).benchmark_symbol);
  }
  return [...out];
}

module.exports = {
  CSI300,
  CSI500,
  CSI1000,
  CHINEXT,
  STAR50,
  DEFAULT_CAP_THRESHOLDS,
  BOARD_BY_PREFIX,
  resolveBoard,
  capThresholds,
  resolveBenchmarkForSymbol,
  resolveBenchmarkSymbols
};
