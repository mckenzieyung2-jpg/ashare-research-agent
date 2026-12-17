const fs = require("fs");
const path = require("path");
const { writeJsonAtomic } = require("./atomic_json_store");
const { runtimePath } = require("./runtime_paths");
const { execFileSync } = require("child_process");
const { resolveSymbolData, resolveSymbolDataAsync } = require("./data_provider");
const { getSignalFromBars } = require("./signal_engine");
const { diagnoseBarsFactor } = require("./factor_diagnostics");
const { computeIndicators } = require("./scanner_indicators");
const { buildFactorInputForScanner } = require("./research/scanner_factor_bridge");
const {
  scoreRowForMode,
  prefetchValueFundamentals,
  prefetchSymbolMeta,
  resolveScanFilters,
  applyScanFilters,
  sortScanRows
} = require("./scanner_modes");
const { applyCrossSectionNeutralization } = require("./factor_neutralization");
const {
  passesPoolEntryFilter,
  passesListingFilter,
  resolveScanFetchDays,
  resolveFilterRules,
  shouldExcludeTechName,
  isStName,
  resolveEffectiveMinAtrPct
} = require("./scanner_filter_rules");
const { classifyTechStock, resolveTechMode, isTechStock } = require("./tech_classifier");
const { getTechSentimentExtras } = require("./sentiment_adapter");
const {
  getDefaultMaxSymbols,
  resolveFunnelConfig,
  applyScannerPoolFunnel
} = require("./scanner_pool_funnel");
const { runScanPipeline } = require("./scan_pipeline");
const {
  LAYER_LITE,
  LAYER_FACTOR,
  LAYER_FULL,
  resolveLayeredScanConfig,
  pickSymbolsForLayer,
  resolveValidationLayer
} = require("./scanner_layers");
const { getPythonSubprocessEnv } = require("./python_subprocess_env");
const { pythonCommand } = require("./python_exec");
const research = require("./research");
const { evaluateFactorAcceptance } = require("./research/factor_acceptance_gate");
const { computeResearchQualityScore } = require("./research/research_quality_score");
const { buildResearchConfidence } = require("./research/research_confidence");
const { debugAlphaResearch } = require("./research/debug_log");
const {
  resolveCompositeRegimeFromBars,
  resolveMultiBenchmarkRegime,
  resolveStyleRegimeMatch,
  resolveStyleBenchmarks,
  regimeWeight: computeRegimeWeight,
  regimeScanHints
} = require("./research/regime_gate");
const config = require("./config.json");

function scannerScoreContract() {
  return resolveScoreContract(config.scanner && config.scanner.score_contract);
}
const { annotateScannerRows, fetchDecisionContext } = require("./worldlens_adapter");
const {
  resolveScoreContract,
  computeBaseSignalScore,
  contractProvenance,
  compareScoreContractOnPitUniverse
} = require("./scanner_score_contract");

// Keep the scanner dependency-free and deterministic across OpenClaw runtimes.
// This is the small subset of p-limit semantics used by the scan pipeline.
function pLimit(concurrency) {
  const limit = Math.max(1, Math.floor(Number(concurrency) || 1));
  let activeCount = 0;
  const queue = [];
  const next = () => {
    if (activeCount >= limit || queue.length === 0) return;
    const task = queue.shift();
    activeCount += 1;
    Promise.resolve()
      .then(task.fn)
      .then(task.resolve, task.reject)
      .finally(() => {
        activeCount -= 1;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}

const SCANNER_RESULTS_PATH = runtimePath("scanner", "scanner_results.json");
const STOCK_POOL_CACHE_PATH = runtimePath("scanner", "stock_pool_cache.json");
const SCANNER_BANNER = "BACKTEST / RESEARCH ONLY";
const SCANNER_ADVICE = "NOT FINANCIAL ADVICE";
const SCAN_DAYS = 120;
const DEFAULT_OUTPUT_ROWS = 8;
const DEFAULT_SKIPPED_ROWS = 8;
const DEFAULT_DETAIL_LEVEL = "detailed";
const PYTHON_MAX_BUFFER = 8 * 1024 * 1024;
const SCANNER_QUALITY_NEUTRAL_SCORE = 70;
const DEFAULT_QUALITY_PENALTY_PROFILE = "robust";
const DEFAULT_QUALITY_PENALTY_PROFILES = {
  robust: {
    ge_90: 1.0,
    ge_75: 0.92,
    ge_60: 0.8,
    lt_60: 0.6
  },
  aggressive: {
    ge_90: 1.0,
    ge_75: 0.97,
    ge_60: 0.9,
    lt_60: 0.78
  }
};

const STOCK_POOL_TIMEOUT_MS = 20000;

function resolveRiskThresholds(options = {}) {
  const cfg = (config.scanner && config.scanner.risk_thresholds) || {};
  const override = options.riskThresholds || options.risk_thresholds || {};
  return {
    min_price: Number(override.min_price ?? cfg.min_price ?? 3),
    min_turnover: Number(override.min_turnover ?? cfg.min_turnover ?? 10000000),
    sentiment_max_volatility: Number(override.sentiment_max_volatility ?? cfg.sentiment_max_volatility ?? 0.05),
    extreme_volatility: Number(override.extreme_volatility ?? cfg.extreme_volatility ?? 0.08),
    pass_score_min: Number(override.pass_score_min ?? cfg.pass_score_min ?? 60),
    turnover_penalty: Number(override.turnover_penalty ?? cfg.turnover_penalty ?? 35),
    volatility_penalty: Number(override.volatility_penalty ?? cfg.volatility_penalty ?? 25)
  };
}

function resolveScanDepth(options = {}) {
  const raw = String(options.depth || options.scanner_depth || config.scanner?.depth || "balanced")
    .trim()
    .toLowerCase();
  if (raw === "fast") {
    return { depth: "fast", fastScan: true, alpha_validation_level: "fast_limited" };
  }
  if (raw === "full") {
    return { depth: "full", fastScan: false, alpha_validation_level: "full" };
  }
  return { depth: "balanced", fastScan: false, alpha_validation_level: "balanced" };
}

function resolveExplicitScanDepthLabel(options = {}, sc = config.scanner || {}) {
  const opt = options.depth ?? options.scanner_depth;
  if (opt != null && String(opt).trim() !== "") {
    return String(opt).trim().toLowerCase();
  }
  if (sc?.depth != null && String(sc.depth).trim() !== "") {
    return String(sc.depth).trim().toLowerCase();
  }
  return null;
}

/** fast_scan config only applies when depth is unset or explicitly fast — not when balanced/full is set */
function resolveEffectiveFastScan(options = {}, depthCfg = {}, smCfg = {}) {
  if (Object.prototype.hasOwnProperty.call(options, "fastScan")) {
    return !!options.fastScan;
  }
  const explicit = resolveExplicitScanDepthLabel(options);
  if (explicit === "balanced" || explicit === "full") {
    return false;
  }
  if (explicit === "fast") {
    return true;
  }
  if (smCfg.fast_scan === true) {
    return true;
  }
  return !!depthCfg.fastScan;
}

const FIXED_MAIN_BOARD_POOL = [
  { symbol: "600519.SH", name: "Kweichow Moutai", board: "main", sector: "consumer" },
  { symbol: "000001.SZ", name: "Ping An Bank", board: "main", sector: "bank" },
  { symbol: "601318.SH", name: "Ping An Insurance", board: "main", sector: "insurance" },
  { symbol: "600036.SH", name: "China Merchants Bank", board: "main", sector: "bank" },
  { symbol: "601398.SH", name: "ICBC", board: "main", sector: "bank" },
  { symbol: "600887.SH", name: "Yili", board: "main", sector: "consumer" }
];

function round(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

function qualityLevel(score) {
  if (!Number.isFinite(score)) return "unknown";
  if (score >= 90) return "high";
  if (score >= 75) return "medium";
  if (score >= 60) return "low";
  return "very_low";
}

function getQualityPenaltyProfiles() {
  const cfgProfiles = config.scanner_quality_penalty?.profiles;
  if (!cfgProfiles || typeof cfgProfiles !== "object") {
    return DEFAULT_QUALITY_PENALTY_PROFILES;
  }
  return {
    ...DEFAULT_QUALITY_PENALTY_PROFILES,
    ...cfgProfiles
  };
}

function getActiveQualityPenaltyProfileName() {
  const raw = String(config.scanner_quality_penalty?.active_profile || DEFAULT_QUALITY_PENALTY_PROFILE).trim();
  const profiles = getQualityPenaltyProfiles();
  return profiles[raw] ? raw : DEFAULT_QUALITY_PENALTY_PROFILE;
}

function getActiveQualityPenaltyProfile() {
  const profiles = getQualityPenaltyProfiles();
  const name = getActiveQualityPenaltyProfileName();
  const selected = profiles[name] || DEFAULT_QUALITY_PENALTY_PROFILES[DEFAULT_QUALITY_PENALTY_PROFILE];
  return {
    name,
    ge_90: Number(selected.ge_90),
    ge_75: Number(selected.ge_75),
    ge_60: Number(selected.ge_60),
    lt_60: Number(selected.lt_60)
  };
}

function normalizeQualityWeight(score) {
  const profile = getActiveQualityPenaltyProfile();
  if (!Number.isFinite(score)) return profile.ge_60;
  if (score >= 90) return profile.ge_90;
  if (score >= 75) return profile.ge_75;
  if (score >= 60) return profile.ge_60;
  return profile.lt_60;
}

function runPython(script) {
  try {
    const out = execFileSync(pythonCommand({ preferLocalVenv: true }), ["-c", script], {
      encoding: "utf8",
      timeout: STOCK_POOL_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: PYTHON_MAX_BUFFER,
      env: getPythonSubprocessEnv()
    });
    return JSON.parse(out);
  } catch (error) {
    if (error && error.code === "ETIMEDOUT") {
      throw new Error(`stock pool python timed out after ${STOCK_POOL_TIMEOUT_MS}ms`);
    }
    if (error && error.code === "ENOBUFS") {
      throw new Error("stock pool python output exceeded maxBuffer");
    }
    throw error;
  }
}

function getStockPool(options = {}) {
  throw new Error("getStockPool is async; use getStockPoolAsync or await resolveStockPool");
}

async function getStockPoolAsync(options = {}) {
  return (await resolveStockPool(options)).pool;
}

async function applyPoolFunnelIfNeeded(pool, meta, options = {}) {
  if (options.skipFunnel) {
    return { pool, meta };
  }
  if (options.pool && !options.applyFunnel) {
    return { pool, meta };
  }
  const funnelCfg = resolveFunnelConfig(options);
  const funnelResult = await applyScannerPoolFunnel(pool, funnelCfg, {
    normalizePool: (raw) => normalizePool(raw, options),
    fixedPool: FIXED_MAIN_BOARD_POOL,
    prefetchSymbolMeta
  });
  return {
    pool: funnelResult.pool,
    meta: {
      ...meta,
      filtered_count: funnelResult.pool.length,
      funnel: funnelResult.meta
    }
  };
}

function readJsonIfExists(filePath) {
  try {
    if (!filePath) return null;
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_) {
    return null;
  }
}

function resolvePoolFilePath() {
  const raw = String(config.scanner_pool_file || "").trim();
  if (!raw) return null;
  return path.isAbsolute(raw) ? raw : path.join(__dirname, raw);
}

function readLocalPoolFile(filePath) {
  const json = readJsonIfExists(filePath);
  if (!Array.isArray(json)) return null;
  return json;
}

function writePoolCache(rawRows, meta = {}) {
  try {
    const payload = {
      generated_at: new Date().toISOString(),
      source: meta.source || "unknown",
      raw_count: Array.isArray(rawRows) ? rawRows.length : 0,
      rows: rawRows || []
    };
    writeJsonAtomic(STOCK_POOL_CACHE_PATH, payload);
  } catch (_) {
    // best-effort cache only
  }
}

function readPoolCache() {
  const json = readJsonIfExists(STOCK_POOL_CACHE_PATH);
  if (!json || !Array.isArray(json.rows)) return null;
  return json;
}

function shouldFailOnStalePoolCache(options = {}) {
  const useCase = String(options.useCase || "").trim().toLowerCase();
  if (useCase === "scan") return true;
  const sc = config.scanner || {};
  return sc.fail_on_stale_pool_cache === true;
}

function resolveRawStockPoolSync(options = {}) {
  if (options.pool) {
    const pool = normalizePool(options.pool, options);
    return {
      pool,
      meta: {
        source: "provided_pool",
        raw_count: options.pool.length,
        filtered_count: pool.length,
        fallback: false
      }
    };
  }

  try {
    const raw = fetchAkshareStockListWithRetry(2);
    writePoolCache(raw, { source: "akshare_stock_info_a_code_name" });
    const pool = normalizePool(raw, options);
    if (pool.length) {
      return {
        pool,
        meta: {
          source: "akshare_stock_info_a_code_name",
          raw_count: raw.length,
          filtered_count: pool.length,
          fallback: false,
          filters: ["main_board_only", "non_technology_name_filter", "non_st_name_filter"]
        }
      };
    }
  } catch (akshareError) {
    if (shouldFailOnStalePoolCache(options)) {
      throw akshareError;
    }
    const cache = readPoolCache();
    if (cache?.rows?.length) {
      const pool = normalizePool(cache.rows, options);
      if (pool.length) {
        return {
          pool,
          meta: {
            source: "stock_pool_cache",
            raw_count: cache.rows.length,
            filtered_count: pool.length,
            fallback: true,
            upstream_error: akshareError.message,
            cache_generated_at: cache.generated_at,
            filters: ["main_board_only", "non_technology_name_filter", "non_st_name_filter"]
          }
        };
      }
    }

    const poolFilePath = resolvePoolFilePath();
    const localRaw = readLocalPoolFile(poolFilePath);
    if (localRaw?.length) {
      const pool = normalizePool(localRaw, options);
      if (pool.length) {
        return {
          pool,
          meta: {
            source: "scanner_pool_file",
            raw_count: localRaw.length,
            filtered_count: pool.length,
            fallback: true,
            upstream_error: akshareError.message,
            pool_file: poolFilePath,
            filters: ["main_board_only", "non_technology_name_filter", "non_st_name_filter"]
          }
        };
      }
    }

    try {
      const raw = fetchBaostockStockList();
      const pool = normalizePool(raw, options);
      if (pool.length) {
        return {
          pool,
          meta: {
            source: "baostock_query_stock_basic",
            raw_count: raw.length,
            filtered_count: pool.length,
            fallback: false,
            upstream_error: akshareError.message,
            filters: ["main_board_only", "non_technology_name_filter", "non_st_name_filter"]
          }
        };
      }
    } catch (baostockError) {
      const pool = normalizePool(FIXED_MAIN_BOARD_POOL, options);
      return {
        pool,
        meta: {
          source: "fixed_main_board_fallback",
          raw_count: FIXED_MAIN_BOARD_POOL.length,
          filtered_count: pool.length,
          fallback: true,
          error: `akshare: ${akshareError.message} | baostock: ${baostockError.message}`,
          filters: ["main_board_only", "non_technology_name_filter", "non_st_name_filter"]
        }
      };
    }

    const pool = normalizePool(FIXED_MAIN_BOARD_POOL, options);
    return {
      pool,
      meta: {
        source: "fixed_main_board_fallback",
        raw_count: FIXED_MAIN_BOARD_POOL.length,
        filtered_count: pool.length,
        fallback: true,
        error: akshareError.message,
        filters: ["main_board_only", "non_technology_name_filter", "non_st_name_filter"]
      }
    };
  }

  const pool = normalizePool(FIXED_MAIN_BOARD_POOL, options);
  return {
    pool,
    meta: {
      source: "fixed_main_board_fallback",
      raw_count: FIXED_MAIN_BOARD_POOL.length,
      filtered_count: pool.length,
      fallback: true,
      error: "AkShare stock list returned no main-board non-technology symbols",
      filters: ["main_board_only", "non_technology_name_filter", "non_st_name_filter"]
    }
  };
}

async function resolveStockPool(options = {}) {
  if (options.pool) {
    const pool = normalizePool(options.pool, options);
    const meta = {
      source: "provided_pool",
      raw_count: options.pool.length,
      filtered_count: pool.length,
      fallback: false
    };
    return applyPoolFunnelIfNeeded(pool, meta, options);
  }
  const rawResult = resolveRawStockPoolSync(options);
  return applyPoolFunnelIfNeeded(rawResult.pool, rawResult.meta, options);
}

function fetchAkshareStockList() {
  const script = `
import json
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare import failed: {e}"}))
    raise SystemExit(0)
try:
    df = ak.stock_info_a_code_name()
    if df is None or df.empty:
        print(json.dumps({"ok": False, "error": "akshare returned empty stock list"}))
        raise SystemExit(0)
    rows = []
    for _, row in df.iterrows():
        code = row.get("code", row.get("证券代码", row.get("代码", "")))
        name = row.get("name", row.get("证券简称", row.get("名称", "")))
        rows.append({"code": str(code).zfill(6), "name": str(name)})
    print(json.dumps({"ok": True, "rows": rows}, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare stock list failed: {e}"}, ensure_ascii=False))
`;
  const result = runPython(script);
  if (!result.ok) {
    throw new Error(result.error || "akshare stock list failed");
  }
  return result.rows || [];
}

function fetchAkshareStockListWithRetry(maxAttempts) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return fetchAkshareStockList();
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("akshare stock list failed");
}

function fetchBaostockStockList() {
  const script = `
import json
try:
    import baostock as bs
except Exception as e:
    print(json.dumps({"ok": False, "error": f"baostock import failed: {e}"}))
    raise SystemExit(0)
lg = bs.login()
if lg.error_code != "0":
    print(json.dumps({"ok": False, "error": f"baostock login failed: {lg.error_msg}"}))
    raise SystemExit(0)
try:
    rs = bs.query_stock_basic()
    rows = []
    while (rs.error_code == "0") and rs.next():
        row = rs.get_row_data()
        code = row[0]
        name = row[1]
        ipo_date = row[2] if len(row) > 2 else ""
        stock_type = row[4] if len(row) > 4 else ""
        status = row[5] if len(row) > 5 else ""
        if stock_type == "1" and status == "1":
            rows.append({"code": code, "name": name, "ipo_date": ipo_date})
    if rows:
        print(json.dumps({"ok": True, "rows": rows}, ensure_ascii=False))
    else:
        print(json.dumps({"ok": False, "error": "baostock returned empty stock basic rows"}))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"baostock stock basic failed: {e}"}, ensure_ascii=False))
finally:
    bs.logout()
`;
  const result = runPython(script);
  if (!result.ok) {
    throw new Error(result.error || "baostock stock list failed");
  }
  return result.rows || [];
}

function normalizePool(rawRows, options = {}) {
  const filterRules = resolveFilterRules(options);
  const seen = new Set();
  const rows = [];
  for (const row of rawRows || []) {
    const code = normalizeCode(row.code || row.symbol);
    const symbol = row.symbol && String(row.symbol).includes(".") ? String(row.symbol).toUpperCase() : toMarketSymbol(code);
    const item = {
      symbol,
      code,
      name: String(row.name || row.symbol || code),
      board: "main",
      sector: row.sector || null,
      ipo_date: row.ipo_date || null
    };
    if (!symbol || seen.has(symbol)) continue;
    if (!isMainBoardSymbol(symbol)) continue;
    if (!passesPoolEntryFilter(item, filterRules).pass) continue;
    seen.add(symbol);
    rows.push(item);
  }
  return rows;
}

function normalizeCode(raw) {
  const match = String(raw || "").match(/\d{6}/);
  return match ? match[0] : "";
}

function toMarketSymbol(code) {
  if (!code) return "";
  if (/^60[0135]\d{3}$/.test(code)) return `${code}.SH`;
  if (/^000\d{3}$/.test(code) || /^001\d{3}$/.test(code)) return `${code}.SZ`;
  return "";
}

function isMainBoardSymbol(symbol) {
  const normalized = String(symbol || "").toUpperCase();
  return /^60[0135]\d{3}\.SH$/.test(normalized) || /^000\d{3}\.SZ$/.test(normalized) || /^001\d{3}\.SZ$/.test(normalized);
}

function isTechSector(item) {
  return shouldExcludeTechName(item);
}

function scoreTrend(indicators, scanOpts = {}) {
  const close = indicators.close;
  const ema5 = indicators.ema5;
  const ema20 = indicators.ema20;
  const ema60 = indicators.ema60;
  const bbBreak = Number.isFinite(indicators.bb_upper) && Number.isFinite(close) && close > indicators.bb_upper;
  const rsi = indicators.rsi;
  const rsiMomentum = Number.isFinite(rsi) && rsi >= 55 && rsi <= 70;
  const volumeSurprise = Number.isFinite(indicators.volume_ratio) && indicators.volume_ratio > 1.5;
  const atrPct =
    Number.isFinite(indicators.atr) && Number.isFinite(close) && close > 0 ? indicators.atr / close : null;
  const minAtrPct = resolveEffectiveMinAtrPct({}, scanOpts);
  const atrPctOk = !Number.isFinite(atrPct) || atrPct >= minAtrPct;

  const checks = {
    ema5_gt_ema20: Number.isFinite(ema5) && Number.isFinite(ema20) && ema5 > ema20,
    ema20_gt_ema60: Number.isFinite(ema20) && Number.isFinite(ema60) && ema20 > ema60,
    close_gt_ema20: Number.isFinite(close) && Number.isFinite(ema20) && close > ema20,
    macd_histogram_gt_0: Number.isFinite(indicators.macd_histogram) && indicators.macd_histogram > 0,
    rsi_momentum_band: rsiMomentum,
    bb_breakout: bbBreak,
    volume_surprise_gt_1_5: volumeSurprise,
    atr_pct_ok: atrPctOk
  };

  const scoreComponents = {};
  let score = 0;
  const add = (key, pts) => {
    if (checks[key]) {
      score += pts;
      scoreComponents[key] = pts;
    }
  };
  add("ema5_gt_ema20", 12);
  add("ema20_gt_ema60", 12);
  add("close_gt_ema20", 10);
  add("macd_histogram_gt_0", 10);
  add("rsi_momentum_band", 8);
  add("bb_breakout", 18);
  add("volume_surprise_gt_1_5", 20);
  add("atr_pct_ok", 10);

  return { score: Math.min(100, score), checks, score_components: scoreComponents };
}

function scoreTapeHeat(indicators, options = {}) {
  const thresholds = resolveRiskThresholds(options);
  const vr = Number(indicators.volume_ratio || 0);
  const ret5 = Number(indicators.recent_return_5d || 0);
  const vol = Number(indicators.volatility || 0);
  const ret5Pct = ret5 * 100;
  const trendVolumeSurprise = options.trendVolumeSurprise === true;
  const checks = {
    volume_ratio_gt_1_5: vr > 1.5,
    recent_return_5d_gt_3pct: ret5 > 0.03,
    recent_return_5d_overheated: ret5Pct >= 10,
    volatility_not_high: vol <= thresholds.sentiment_max_volatility
  };
  const scoreComponents = {};
  let score = 0;
  if (checks.volume_ratio_gt_1_5) {
    let pts = Math.min(40, 25 + (vr - 1.5) * 20);
    if (trendVolumeSurprise) pts = Math.round(pts * 0.55);
    if (vr >= 4) pts = Math.round(pts * 0.75);
    score += pts;
    scoreComponents.volume_ratio = pts;
  }
  if (checks.recent_return_5d_gt_3pct) {
    let pts = Math.min(30, 16 + (ret5 - 0.03) * 220);
    if (ret5Pct >= 25) pts = Math.max(2, 8 - (ret5Pct - 25) * 0.5);
    else if (ret5Pct >= 15) pts = Math.max(4, 14 - (ret5Pct - 15) * 1.0);
    else if (ret5Pct >= 10) pts = Math.max(8, 22 - (ret5Pct - 10) * 1.6);
    score += pts;
    scoreComponents.recent_return_5d = pts;
  }
  if (checks.volatility_not_high) {
    score += 25;
    scoreComponents.volatility_control = 25;
  }
  if (ret5Pct >= 10) {
    const penalty = ret5Pct >= 25 ? Math.min(32, 12 + (ret5Pct - 25) * 0.8) : Math.min(28, (ret5Pct - 10) * 1.8);
    score -= penalty;
    scoreComponents.overheat_penalty = -round(penalty, 1);
  }
  return { score: Math.min(100, Math.max(0, Math.round(score))), checks, score_components: scoreComponents };
}

function scoreNewsSentiment(indicators, item = {}, extras = {}, multimodalSnapshot = null) {
  if (multimodalSnapshot && Number.isFinite(multimodalSnapshot.text_sentiment)) {
    const raw = Number(multimodalSnapshot.text_sentiment);
    const scaled = Math.round(50 + raw * 25);
    return {
      score: Math.max(0, Math.min(100, scaled)),
      used: true,
      source: "multimodal_text_sentiment",
      checks: { real_sentiment: true }
    };
  }
  if (extras && extras.used === true && Number.isFinite(extras.sentiment_score)) {
    return {
      score: Math.max(0, Math.min(100, Math.round(extras.sentiment_score))),
      used: true,
      source: extras.source || "tech_sentiment_extras",
      checks: { real_sentiment: true }
    };
  }
  if (extras && !extras.skipped && Number.isFinite(extras.sentiment_bonus) && extras.sentiment_bonus > 0) {
    return {
      score: Math.min(100, 55 + extras.sentiment_bonus),
      used: true,
      source: "tech_sentiment_bonus",
      checks: { real_sentiment: true }
    };
  }
  return { score: null, used: false, source: null, checks: { real_sentiment: false } };
}

function scoreSentiment(indicators, item = {}, extras = {}) {
  const tape = scoreTapeHeat(indicators);
  const techMode = resolveTechMode();
  const techInfo = classifyTechStock(item);
  let score = tape.score;
  if (techMode.enabled && techInfo.is_tech) {
    score = Math.round(score * techMode.sentiment_boost);
    if (Number.isFinite(extras.sentiment_bonus) && extras.sentiment_bonus > 0) {
      score = Math.min(100, score + extras.sentiment_bonus);
    }
  }
  return {
    score: Math.min(100, Math.round(score)),
    checks: tape.checks,
    score_components: tape.score_components,
    tape_heat_score: tape.score
  };
}

function scoreRisk(item, indicators, bars, options = {}) {
  const reasons = [];
  const breakdown = {};
  const latest = bars[bars.length - 1];
  let score = 100;
  const thresholds = resolveRiskThresholds(options);
  const filterRules = resolveFilterRules(options);
  const techMode = resolveTechMode();
  const techStock = isTechStock(item, techMode);

  if (!isMainBoardSymbol(item.symbol)) {
    reasons.push("non-main-board symbol filtered");
    breakdown.board_filter = 0;
    score = 0;
  }
  if (shouldExcludeTechName(item, filterRules)) {
    reasons.push("technology sector filtered");
    breakdown.tech_filter = 0;
    score = 0;
  }
  if (isStName(item.name)) {
    reasons.push("ST symbol filtered");
    breakdown.st_filter = 0;
    score = 0;
  }
  if (!latest || latest.volume <= 0) {
    reasons.push("suspended or zero-volume bar filtered");
    breakdown.liquidity_filter = 0;
    score = 0;
  }
  if (indicators.close < thresholds.min_price) {
    reasons.push(`price below ${thresholds.min_price} CNY filtered`);
    breakdown.price_filter = 0;
    score = 0;
  }
  if (indicators.turnover < thresholds.min_turnover) {
    reasons.push("turnover too low");
    score -= thresholds.turnover_penalty;
    breakdown.turnover_penalty = -thresholds.turnover_penalty;
  }
  if (indicators.volatility > thresholds.extreme_volatility) {
    reasons.push("extreme volatility filtered");
    breakdown.volatility_filter = 0;
    score = 0;
  } else if (indicators.volatility > thresholds.sentiment_max_volatility) {
    reasons.push("volatility elevated");
    const penalty = techStock ? thresholds.volatility_penalty * techMode.volatility_penalty_factor : thresholds.volatility_penalty;
    score -= penalty;
    breakdown.volatility_penalty = -penalty;
  }

  const rounded = Math.max(0, Math.round(score));
  breakdown.final_risk_score = rounded;
  return {
    score: rounded,
    pass: rounded >= thresholds.pass_score_min && reasons.every((r) => !r.includes("filtered")),
    reasons,
    risk_breakdown: breakdown,
    thresholds
  };
}

function classifyCandidate(trend, tapeHeat, risk, scanOpts = {}) {
  const requireVolRaw =
    scanOpts.requireVolumeSurprise ?? scanOpts.require_volume_surprise ?? config.scanner?.require_volume_surprise;
  const requireVol = requireVolRaw !== false;
  const momentumSignal =
    trend.checks.bb_breakout ||
    trend.checks.rsi_momentum_band ||
    (trend.checks.ema5_gt_ema20 && trend.checks.close_gt_ema20);
  return (
    momentumSignal &&
    (!requireVol || trend.checks.volume_surprise_gt_1_5) &&
    risk.pass
  );
}

function classifyCandidateType(ctx = {}) {
  const { trend, tapeHeat, indicators, scanMode, row = {}, newsSentiment } = ctx;
  const checks = trend?.checks || {};
  if (scanMode === "value" && row.value_score_components && !row.value_fallback) return "value_quality";
  if (row.tech_mode_applied || row.tech_category) return "tech_momentum";
  if (checks.bb_breakout && checks.volume_surprise_gt_1_5) return "trend_breakout";
  if ((tapeHeat?.score || 0) >= 65 && checks.volume_surprise_gt_1_5) return "volume_price_momentum";
  if (checks.ema20_gt_ema60 && !checks.close_gt_ema20 && checks.macd_histogram_gt_0) return "pullback_watch";
  if (Number.isFinite(indicators?.volatility) && indicators.volatility <= 0.03 && (trend?.score || 0) >= 50) {
    return "low_vol_stable";
  }
  if (checks.rsi_momentum_band && !checks.ema5_gt_ema20) return "reversal_candidate";
  if (newsSentiment?.used && (newsSentiment.score || 0) >= 60) return "volume_price_momentum";
  if ((row.final_score || 0) >= 55) return "weak_candidate";
  return "weak_candidate";
}

function resolveWatchLevel(row) {
  if (row.candidate && (row.final_score || 0) >= 75) return "high";
  if (row.candidate || (row.final_score || 0) >= 70) return "medium";
  return "low";
}

function weightOrNeutral(v) {
  return Number.isFinite(v) ? v : 1;
}

function computeBoundedScannerScore(input = {}) {
  const base = Number.isFinite(input.base_signal_score) ? input.base_signal_score : 0;
  const confidence = input.research_confidence || { gate: "accept", score: 70 };
  const rewards = [];
  const penalties = [];
  if (confidence.gate === "hard_reject") {
    penalties.push({ name: "research_hard_reject", points: -base, reason: (confidence.reasons || []).join(";") });
    return { base_score: base, rewards, penalties, final_score: 0, hard_rejected: true };
  }
  if (confidence.gate === "unvalidated") {
    penalties.push({ name: "research_unvalidated", points: -3, reason: (confidence.reasons || []).join(";") || "research_evidence_deferred" });
  }

  const confidenceScore = Number.isFinite(confidence.score) ? confidence.score : 70;
  if (confidence.gate === "unvalidated") {
    // Data quality may be excellent, but it is not predictive evidence and must
    // never create a research-confidence reward.
  } else if (confidenceScore >= 70) {
    const points = Math.min(5, (confidenceScore - 70) * 0.16);
    if (points > 0) rewards.push({ name: "research_confidence", points: round(points, 2) });
  } else {
    let points = (70 - confidenceScore) * 0.3;
    if (confidence.gate === "soft_reject") points += 4;
    penalties.push({
      name: "research_confidence",
      points: -round(Math.min(12, points), 2),
      reason: (confidence.reasons || []).join(";") || confidence.gate
    });
  }

  const boundedWeightAdjustment = (name, weight, maxPenalty, maxReward = 3) => {
    const w = weightOrNeutral(weight);
    if (w < 1) penalties.push({ name, points: -round(Math.min(maxPenalty, (1 - w) * 25), 2) });
    else if (w > 1) rewards.push({ name, points: round(Math.min(maxReward, (w - 1) * 20), 2) });
  };
  boundedWeightAdjustment("market_regime", input.regime_weight, 8, 4);
  boundedWeightAdjustment("liquidity", input.liquidity_weight, 8, 2);
  if (Number(input.crowding_penalty ?? 1) < 1) {
    penalties.push({ name: "crowding", points: -round(Math.min(6, (1 - input.crowding_penalty) * 50), 2) });
  }
  const rewardTotal = rewards.reduce((sum, row) => sum + row.points, 0);
  const penaltyTotal = penalties.reduce((sum, row) => sum + row.points, 0);
  return {
    base_score: base,
    rewards,
    penalties,
    reward_total: round(rewardTotal, 2),
    penalty_total: round(penaltyTotal, 2),
    final_score: Math.round(Math.max(0, Math.min(100, base + rewardTotal + penaltyTotal))),
    hard_rejected: false
  };
}

function buildWeightedScoreComponents(input = {}) {
  const contract = resolveScoreContract(
    input.score_contract || (config.scanner && config.scanner.score_contract)
  );
  const trendScore = Number.isFinite(input.trend_score) ? input.trend_score : 0;
  const tapeHeatScore = Number.isFinite(input.tape_heat_score) ? input.tape_heat_score : 0;
  const riskScore = Number.isFinite(input.risk_score) ? input.risk_score : 0;
  const wTrend = contract.weights.trend;
  const wTape = contract.weights.tape_heat;
  const wRisk = contract.weights.risk;
  const trendContrib = round(trendScore * wTrend, 1);
  const tapeContrib = round(tapeHeatScore * wTape, 1);
  const riskContrib = round(riskScore * wRisk, 1);
  const baseSignal =
    Number.isFinite(input.base_signal_score)
      ? input.base_signal_score
      : computeBaseSignalScore(trendScore, tapeHeatScore, riskScore, contract);

  const multipliers = {
    data_quality_weight: round(weightOrNeutral(input.data_quality_weight), 4),
    factor_health_weight: round(weightOrNeutral(input.factor_health_weight), 4),
    regime_weight: round(weightOrNeutral(input.regime_weight), 4),
    liquidity_weight: round(weightOrNeutral(input.liquidity_weight), 4),
    alpha_stability_weight: round(weightOrNeutral(input.alpha_stability_weight), 4),
    rank_ic_downweight: round(weightOrNeutral(input.rank_ic_downweight), 4)
  };

  const bounded = computeBoundedScannerScore({ ...input, base_signal_score: baseSignal });
  const computedFinal = bounded.final_score;
  const finalScore = Number.isFinite(input.final_score) ? input.final_score : computedFinal;
  const path = [
    { stage: "base_signal", score: baseSignal },
    ...bounded.rewards.map((row) => ({ stage: row.name, points: row.points, type: "reward" })),
    ...bounded.penalties.map((row) => ({ stage: row.name, points: row.points, type: "penalty" })),
    { stage: "final", score: finalScore }
  ];

  const majorPenalties = [];
  const regimeLabel =
    typeof input.market_regime === "string"
      ? input.market_regime
      : input.market_regime?.regime || "unknown";
  if (multipliers.data_quality_weight < 0.95) {
    majorPenalties.push(
      `data_quality_weight=${multipliers.data_quality_weight}: 数据质量偏低，拉低排序可信度`
    );
  }
  if (multipliers.factor_health_weight < 0.95) {
    if (input.factor_hard_reject) {
      majorPenalties.push(
        `factor_health_weight=${multipliers.factor_health_weight}: factor hard reject / weak alpha evidence`
      );
    } else {
      majorPenalties.push(
        `factor_health_weight=${multipliers.factor_health_weight}: 因子健康度偏弱或 Alpha 证据不足`
      );
    }
  }
  if (multipliers.regime_weight < 0.95) {
    majorPenalties.push(
      `regime_weight=${multipliers.regime_weight}: ${regimeLabel === "sideways" ? "sideways market reduces momentum confidence" : "market regime reduces signal confidence"}`
    );
  }
  if (multipliers.liquidity_weight < 0.95) {
    majorPenalties.push(`liquidity_weight=${multipliers.liquidity_weight}: 流动性/成交额偏弱`);
  }
  if (multipliers.alpha_stability_weight < 0.95) {
    majorPenalties.push(
      `alpha_stability_weight=${multipliers.alpha_stability_weight}: rolling IC stability weak`
    );
  }
  if (multipliers.rank_ic_downweight < 1) {
    majorPenalties.push(`rank_ic_downweight=${multipliers.rank_ic_downweight}: rank IC 低于阈值，IC 降权`);
  }

  const highTrend = trendScore >= 65;
  const lowFinal = finalScore < baseSignal - 8;
  let plainLanguage;
  if (highTrend && lowFinal) {
    plainLanguage = "不是技术面差，而是 Alpha/factor gate 或市场体制压分，因此 final_score 偏低。";
  } else if (baseSignal >= finalScore + 5) {
    plainLanguage = "技术/量价基础分不低，但 Alpha 验证和市场体制显著压分，因此 final_score 偏低。";
  } else if (majorPenalties.length) {
    plainLanguage = `基础结构分 ${baseSignal}，经权重调整后为 ${finalScore}；主要压分来自 ${majorPenalties.slice(0, 2).map((p) => p.split(":")[0]).join("、")}。`;
  } else {
    plainLanguage = `基础结构分 ${baseSignal} 与最终分 ${finalScore} 接近，权重未显著压分。`;
  }

  return {
    base: {
      trend: { score: trendScore, weight: wTrend, contribution: trendContrib },
      tape_heat: { score: tapeHeatScore, weight: wTape, contribution: tapeContrib },
      risk: { score: riskScore, weight: wRisk, contribution: riskContrib },
      base_signal_score: baseSignal
    },
    multipliers,
    legacy_multipliers_deprecated: true,
    research_confidence: input.research_confidence || null,
    rewards: bounded.rewards,
    penalties: bounded.penalties,
    reward_total: bounded.reward_total ?? 0,
    penalty_total: bounded.penalty_total ?? 0,
    scoring_method: "bounded_additive_v1",
    sequential_score_path: path,
    major_penalties: majorPenalties,
    plain_language: plainLanguage,
    score_contract: contractProvenance(contract)
  };
}

function formatWeightedScoreExplanation(row) {
  const w = row.weighted_score_components || buildWeightedScoreComponents(row);
  if (!w?.base) return "";
  const b = w.base;
  const m = w.multipliers || {};
  const lines = [
    `${row.symbol} ${row.name}`,
    `- 最终分：${row.final_score ?? "—"}`,
    `- 基础结构分：${b.base_signal_score} = 技术 ${b.trend.contribution} + 量价 ${b.tape_heat.contribution} + 风险 ${b.risk.contribution}`,
    `- Alpha 权重：factor_health ${m.factor_health_weight ?? 1} / alpha_stability ${m.alpha_stability_weight ?? 1} / rank_ic ${m.rank_ic_downweight ?? 1}`,
    `- 环境权重：regime ${m.regime_weight ?? 1} / liquidity ${m.liquidity_weight ?? 1} / data_quality ${m.data_quality_weight ?? 1}`
  ];
  const penalties = (w.major_penalties || []).slice(0, 3);
  if (penalties.length) {
    lines.push(`- 主要压分：${penalties.join("；")}`);
  }
  if (w.plain_language) {
    lines.push(`- 解释：${w.plain_language}`);
  }
  return lines.join("\n");
}

function buildScoreBreakdown(row) {
  const weighted =
    row.weighted_score_components ||
    buildWeightedScoreComponents({
      trend_score: row.trend_score,
      tape_heat_score: row.tape_heat_score,
      risk_score: row.risk_score,
      base_signal_score: row.base_signal_score ?? row.final_score_raw,
      final_score: row.final_score,
      data_quality_weight: row.data_quality_weight ?? row.confidence?.weight,
      factor_health_weight: row.factor_health_weight,
      regime_weight: row.regime_weight,
      liquidity_weight: row.liquidity_weight,
      alpha_stability_weight: row.alpha_stability_weight,
      rank_ic_downweight: row.rank_ic_downweight,
      research_confidence: row.research_confidence,
      crowding_penalty: row.crowding_penalty,
      factor_hard_reject: row.factor_hard_reject,
      market_regime: row.market_regime
    });
  return {
    base_signal_score: row.base_signal_score ?? row.final_score_raw ?? null,
    trend_score: row.trend_score ?? null,
    tape_heat_score: row.tape_heat_score ?? null,
    news_sentiment_score: row.news_sentiment_score ?? null,
    risk_score: row.risk_score ?? null,
    data_quality_weight: row.data_quality_weight ?? row.confidence?.weight ?? null,
    factor_health_weight: row.factor_health_weight ?? null,
    regime_weight: row.regime_weight ?? null,
    liquidity_weight: row.liquidity_weight ?? null,
    alpha_stability_weight: row.alpha_stability_weight ?? null,
    rank_ic_downweight: row.rank_ic_downweight ?? null,
    research_confidence: row.research_confidence ?? null,
    mode_score: row.mode_score ?? null,
    rank_score: row.rank_score ?? null,
    final_score: row.final_score ?? null,
    score_components: row.score_components ?? null,
    value_score_components: row.value_score_components ?? null,
    trend_score_components: row.trend?.score_components ?? row.checks?.trend_score_components ?? null,
    weighted_score_components: weighted,
    score_contract: contractProvenance(
      row.score_contract || (config.scanner && config.scanner.score_contract)
    )
  };
}

function computeLiquidityWeight(indicators, item = {}, scanOpts = {}) {
  const turnover = Number(indicators?.turnover ?? 0);
  const volumeRatio = Number(indicators?.volume_ratio ?? 1);
  const snapshot = item._snapshot || scanOpts.snapshot || {};
  const amount = Number(snapshot.amount ?? 0);
  const funnelCfg = resolveFunnelConfig(config);
  const minAmount = Number(funnelCfg.min_amount ?? 50000000);
  const thresholds = resolveRiskThresholds(scanOpts);

  let weight = 1.0;
  if (turnover > 0 && turnover < thresholds.min_turnover) {
    weight *= 0.72 + 0.28 * Math.min(1, turnover / thresholds.min_turnover);
  }
  if (amount > 0 && amount < minAmount * 2) {
    weight *= 0.82 + 0.18 * Math.min(1, amount / (minAmount * 2));
  }
  if (volumeRatio < 0.8) weight *= 0.9;
  return round(Math.min(1.08, Math.max(0.65, weight)), 4);
}

function inferScanSignalType(trend, candidate) {
  if (candidate === "mean_reversion" || candidate === "reversal") return "mean_reversion";
  if (trend?.checks?.bb_breakout || trend?.checks?.ema5_gt_ema20) return "momentum";
  return "momentum";
}

function buildDataFetchOptions(scanOptions = {}) {
  const opts = { useCase: "scan" };
  if (scanOptions.source) opts.source = scanOptions.source;
  return opts;
}

function resolveSourceMeta(options = {}) {
  if (options.source) {
    return { selected_source: options.source, source_origin: "cli_override" };
  }
  const cfg = String(config.akshare_source || "sina").toLowerCase();
  return { selected_source: cfg, source_origin: "config_default" };
}

async function resolveMarketRegimeForScan(barCache, dataOpts = {}) {
  const sym = config.regime_gate?.benchmark_symbol || "000001.SZ";
  let bars = barCache?.get?.(sym)?.bars;
  if (!bars || !bars.length) {
    try {
      const resolved = await resolveSymbolDataAsync(sym, SCAN_DAYS, { useCase: "scan", ...dataOpts });
      bars = resolved?.bars;
    } catch (_) {
      return { regime: "unknown" };
    }
  }
  const filtered = (bars || []).filter((b) => Number.isFinite(b.close) && Number.isFinite(b.volume));
  if (filtered.length < 30) return { regime: "unknown" };
  return resolveCompositeRegimeFromBars(filtered);
}

function skippedScanRow(item, reason, source = "unknown", extra = {}) {
  return {
    symbol: item.symbol,
    name: item.name,
    skipped: true,
    reason,
    source,
    ...extra
  };
}

/** 使用已拉取的日线 resolved；scanOpts.fastScan 可显式覆盖 config.alpha_research.scanner.fast_scan */
async function buildScanRow(item, resolved, scanOpts = {}) {
  const bars = (resolved.bars || []).filter((b) => Number.isFinite(b.close) && Number.isFinite(b.volume));
  const listingCheck = passesListingFilter(item, bars);
  if (!listingCheck.pass) {
    return {
      symbol: item.symbol,
      name: item.name,
      skipped: true,
      reason: listingCheck.reason,
      listed_trading_days: listingCheck.listed_trading_days,
      source: resolved.source || "unknown"
    };
  }
  if (bars.length < 80) {
    return {
      symbol: item.symbol,
      name: item.name,
      skipped: true,
      reason: "insufficient daily bars",
      source: resolved.source || "unknown"
    };
  }

  const arCfg = config.alpha_research || {};
  const smCfg = arCfg.scanner || {};
  const depthCfg = resolveScanDepth(scanOpts);
  const fastScan = resolveEffectiveFastScan(scanOpts, depthCfg, smCfg);
  const validationLayer = scanOpts.validationLayer || LAYER_FULL;
  const liteOnly = validationLayer === LAYER_LITE;
  const factorOnly = validationLayer === LAYER_FACTOR;
  const fullValidation = validationLayer === LAYER_FULL;

  const indicators = computeIndicators(bars);
  const techInfo = classifyTechStock(item);
  const techMode = resolveTechMode();
  const minAtrPct = resolveEffectiveMinAtrPct(item, scanOpts);
  const atrPct =
    Number.isFinite(indicators.atr) && Number.isFinite(indicators.close) && indicators.close > 0
      ? indicators.atr / indicators.close
      : null;
  if (Number.isFinite(atrPct) && atrPct < minAtrPct) {
    return skippedScanRow(item, "zombie_low_atr", resolved.source || "unknown");
  }

  let techSentimentExtras = { sentiment_bonus: 0, skipped: true };
  if (techMode.enabled && techInfo.is_tech && !fastScan) {
    techSentimentExtras = getTechSentimentExtras(item.symbol, {
      item,
      skip_etf: scanOpts.skipTechEtf === true,
      skip_lhb: scanOpts.skipTechLhb === true
    });
  }

  const trend = scoreTrend(indicators, scanOpts);
  const tapeHeat = scoreTapeHeat(indicators, {
    ...scanOpts,
    trendVolumeSurprise: trend.checks?.volume_surprise_gt_1_5 === true
  });
  const sentiment = scoreSentiment(indicators, item, techSentimentExtras);
  const risk = scoreRisk(item, indicators, bars, scanOpts);
  const signal = getSignalFromBars(bars, resolved.source || "unknown", { quality: resolved.quality });

  const alphaScanMode = String(smCfg.mode || "off").toLowerCase();

  let factorInput = null;
  let multimodal_snapshot = null;
  let factor_orientation = null;
  let oriented_signal = null;
  let factorDiag = null;
  if (!liteOnly) {
    const built = await buildFactorInputForScanner(item, bars, {
      fastScan: fastScan || factorOnly,
      skip_sentiment: scanOpts.skipSentiment === true || factorOnly
    });
    factorInput = built.factorInput;
    multimodal_snapshot = built.multimodal_snapshot;
    factor_orientation = built.factor_orientation;
    oriented_signal = built.oriented_signal;
    factorDiag = diagnoseBarsFactor(bars, factorInput);
  } else {
    factorDiag = {
      enabled: false,
      usable: false,
      reason: "lite_screen_skipped",
      factor_health: "unknown",
      rank_ic: null
    };
  }
  const newsSentiment = scoreNewsSentiment(indicators, item, techSentimentExtras, multimodal_snapshot);
  const scoreContract = scannerScoreContract();
  const baseSignalScore = computeBaseSignalScore(trend.score, tapeHeat.score, risk.score, scoreContract);
  let qualityScore = Number(resolved.quality?.score);
  let dataQualityWeight = normalizeQualityWeight(qualityScore);
  const liquidityWeight = computeLiquidityWeight(indicators, item, scanOpts);

  let alpha_scanner = null;
  let alpha_stability_weight = 1;
  let alpha_stability_score = null;
  let gateExtras = { rolling_ic: null, robustness: null, overfit: null, purged_cv: null, decay: null, feature_correlation: null };
  if (
    fullValidation &&
    !fastScan &&
    factorInput &&
    (alphaScanMode === "lite" || alphaScanMode === "full")
  ) {
    const { rollingIcProfile } = require("./research/rolling_ic");
    const ric = rollingIcProfile(bars, factorInput, {
      forward_horizon: Number(arCfg.forward_horizon || 5),
      config: arCfg
    });
    alpha_scanner = { rolling_ic: ric };
    gateExtras.rolling_ic = ric;
    if (ric.usable && Number.isFinite(ric.rank_ic_ir)) {
      const t = Math.min(1, Math.max(0, ric.rank_ic_ir / 0.35));
      alpha_stability_weight = 0.86 + 0.14 * t;
      alpha_stability_score = Math.round(55 + 45 * t);
    } else if (ric.usable && Number.isFinite(ric.ic_ir)) {
      const t = Math.min(1, Math.max(0, ric.ic_ir / 0.35));
      alpha_stability_weight = 0.88 + 0.12 * t;
      alpha_stability_score = Math.round(58 + 40 * t);
    }
    if (alphaScanMode === "lite" || alphaScanMode === "full") {
      const lite = research.runAlphaResearchLite(bars, factorInput, {
        forward_horizon: Number(arCfg.forward_horizon || 5),
        config: arCfg
      });
      gateExtras.robustness = lite.robustness;
      gateExtras.overfit = lite.overfit;
      gateExtras.purged_cv = require("./research/overfit_checks").purgedCvIcSummary(bars, factorInput, {
        forward_horizon: Number(arCfg.forward_horizon || 5),
        config: arCfg
      });
      gateExtras.decay = require("./research/alpha_decay").decayProfile(bars, factorInput, undefined, {
        config: arCfg
      });
      if (alphaScanMode === "full") {
        const momentum = require("./research/factor_lab").momentumFactor20(bars);
        const scanF = require("./research/factor_lab").buildScannerStyleFactorInput(bars);
        gateExtras.feature_correlation = require("./research/feature_correlation").correlationMatrix({
          primary: factorInput.map((v) => (v === null ? NaN : v)),
          momentum20: momentum.map((v) => (v === null ? NaN : v)),
          scanner_style: scanF.map((v) => (v === null ? NaN : v))
        });
      }
    }
  }

  const factorAcceptance = liteOnly
    ? {
        accepted: false,
        hard_reject: false,
        soft_reject: false,
        unvalidated: true,
        validation_status: "deferred",
        rejection_reasons: [],
        hard_rejection_reasons: [],
        soft_reject_reasons: [],
        confidence_level: "medium",
        usable_horizon: Number(arCfg.forward_horizon || 5),
        decay_warning: false,
        factor_health_weight_override: null,
        skipped: true,
        skip_reason: "lite_screen_layer"
      }
    : evaluateFactorAcceptance({
        factor_diagnostics: factorDiag,
        rolling_ic: gateExtras.rolling_ic,
        robustness: gateExtras.robustness,
        overfit: gateExtras.overfit,
        purged_cv: gateExtras.purged_cv,
        decay: gateExtras.decay,
        feature_correlation: gateExtras.feature_correlation
      });
  if (!liteOnly) {
    debugAlphaResearch({
      hypothesisId: "H2_gate_inputs",
      location: "market_scanner.js:evaluateFactorAcceptance",
      message: "scanner gate inputs include decay and feature_correlation",
      data: {
        has_decay: gateExtras.decay != null,
        has_feature_correlation: gateExtras.feature_correlation != null,
        gate_hard_reject: factorAcceptance.hard_reject,
        gate_soft_reject: factorAcceptance.soft_reject
      }
    });
  }
  const researchQuality = liteOnly
    ? { score: null, components: { lite_screen: true } }
    : computeResearchQualityScore(
        { factor_diagnostics: factorDiag, ...gateExtras },
        factorAcceptance,
        resolved.quality
      );
  const researchConfidence = liteOnly
    ? {
        gate: "unvalidated",
        score: Number.isFinite(qualityScore) ? qualityScore : SCANNER_QUALITY_NEUTRAL_SCORE,
        predictive_strength: null,
        temporal_stability: null,
        oos_robustness: null,
        uniqueness: null,
        data_quality: Number.isFinite(qualityScore) ? qualityScore : SCANNER_QUALITY_NEUTRAL_SCORE,
        reasons: ["lite_screen_research_evidence_deferred"],
        methodology: "lite_data_quality_only"
      }
    : buildResearchConfidence(
        { factor_diagnostics: factorDiag, factor_orientation, ...gateExtras },
        factorAcceptance,
        resolved.quality
      );

  const factorHardReject = factorAcceptance.hard_reject === true;
  const factorSoftReject = factorAcceptance.soft_reject === true;

  const legacyFactorHealthWeight =
    factorDiag.factor_health === "strong" ? 1.06 :
    factorDiag.factor_health === "good" ? 1.02 :
    factorDiag.factor_health === "weak" ? 0.95 : 1.0;
  const factorHealthWeight = factorHardReject
    ? 0.35
    : factorAcceptance.factor_health_weight_override != null
      ? factorAcceptance.factor_health_weight_override
      : legacyFactorHealthWeight;

  const candidate = factorHardReject ? false : classifyCandidate(trend, tapeHeat, risk, scanOpts);
  const marketRegime = scanOpts.marketRegime || { regime: "unknown" };
  const regimeWeight = computeRegimeWeight(marketRegime.overall || marketRegime, {
    signal_type: inferScanSignalType(trend, candidate),
    candidate
  });
  const styleRegimeMatch = resolveStyleRegimeMatch(item, marketRegime);

  const lowIcThreshold = Number(
    scanOpts.lowRankIcThreshold ??
      config.scanner?.low_rank_ic_downweight_threshold ??
      arCfg.ic_weight_adjustment?.weak_ic_threshold ??
      0.05
  );
  let rankIcDownweight = 1;
  if (
    config.scanner?.low_rank_ic_downweight_enabled !== false &&
    factor_orientation?.rank_ic != null &&
    Math.abs(factor_orientation.rank_ic) < lowIcThreshold
  ) {
    rankIcDownweight = 0.92;
  }

  const tapeHeatCrowdingPenalty = tapeHeat.score > 85 ? 0.92 : 1;

  const boundedScore = computeBoundedScannerScore({
    base_signal_score: baseSignalScore,
    research_confidence: researchConfidence,
    regime_weight: regimeWeight,
    liquidity_weight: liquidityWeight,
    crowding_penalty: tapeHeatCrowdingPenalty
  });
  const finalScore = boundedScore.final_score;

  const scoringMode = String(scanOpts.scanMode || config.scanner?.mode || "default").toLowerCase();
  const valueMeta = scanOpts.valueCache?.get?.(item.symbol) || null;
  const symbolMeta = scanOpts.symbolMetaCache?.get?.(item.symbol) || null;
  const modePatch = scoreRowForMode(
    {
      final_score: finalScore,
      tech_category: techInfo.tech_category,
      tech_mode_applied: techMode.enabled && techInfo.is_tech
    },
    indicators,
    scoringMode,
    valueMeta
  );

  if (modePatch.value_fallback_degraded) {
    const penalty = Number(modePatch.value_fallback_confidence_penalty || 0.75);
    qualityScore = Number.isFinite(qualityScore) ? Math.round(qualityScore * penalty) : SCANNER_QUALITY_NEUTRAL_SCORE;
    dataQualityWeight = normalizeQualityWeight(qualityScore) * penalty;
  }

  const rowDraft = {
    final_score: finalScore,
    candidate,
    value_score_components: modePatch.value_score_components,
    value_fallback: modePatch.value_fallback,
    tech_mode_applied: techMode.enabled && techInfo.is_tech,
    tech_category: techInfo.tech_category
  };
  const candidateType = classifyCandidateType({
    trend,
    tapeHeat,
    indicators,
    scanMode: scoringMode,
    row: rowDraft,
    newsSentiment
  });
  const watchLevel = resolveWatchLevel({ ...rowDraft, final_score: finalScore });
  const primaryReasons = buildWatchReasons({
    checks: { trend: trend.checks, sentiment: tapeHeat.checks },
    confidence: { level: qualityLevel(qualityScore) },
    factor_diagnostics: factorDiag,
    tape_heat_score: tapeHeat.score,
    news_sentiment_score: newsSentiment.used ? newsSentiment.score : null,
    candidate_type: candidateType
  });
  const primaryRisks = buildCautions({
    checks: { trend: trend.checks, sentiment: tapeHeat.checks },
    confidence: { level: qualityLevel(qualityScore) },
    risk_reasons: risk.reasons,
    factor_diagnostics: factorDiag,
    alpha_stability_score: alpha_stability_score,
    value_fallback_degraded: modePatch.value_fallback_degraded
  });
  const scoreBreakdown = buildScoreBreakdown({
    base_signal_score: baseSignalScore,
    trend_score: trend.score,
    tape_heat_score: tapeHeat.score,
    news_sentiment_score: newsSentiment.used ? newsSentiment.score : null,
    risk_score: risk.score,
    data_quality_weight: round(dataQualityWeight, 4),
    factor_health_weight: round(factorHealthWeight, 4),
    regime_weight: round(regimeWeight, 4),
    liquidity_weight: round(liquidityWeight, 4),
    alpha_stability_weight: round(alpha_stability_weight, 4),
    rank_ic_downweight: rankIcDownweight < 1 ? round(rankIcDownweight, 4) : null,
    mode_score: modePatch.mode_score,
    rank_score: modePatch.rank_score,
    final_score: finalScore,
    score_components: modePatch.score_components || null,
    value_score_components: modePatch.value_score_components || null,
    trend: trend,
    factor_hard_reject: factorHardReject,
    research_confidence: researchConfidence,
    crowding_penalty: tapeHeatCrowdingPenalty,
    market_regime: marketRegime.overall || marketRegime,
    score_contract: scoreContract
  });
  const weightedScoreComponents = scoreBreakdown.weighted_score_components;

  return {
    symbol: item.symbol,
    name: item.name,
    sector: item.sector || null,
    pct_chg: item._snapshot?.pct_chg ?? item.pct_chg ?? null,
    tech_category: techInfo.tech_category,
    tech_mode_applied: techMode.enabled && techInfo.is_tech,
    tech_sentiment_extras: techSentimentExtras.skipped ? null : techSentimentExtras,
    industry: symbolMeta?.industry || item.industry || null,
    float_market_cap: symbolMeta?.float_market_cap ?? null,
    symbol_meta: symbolMeta || null,
    watchlist_pinned: item.watchlist_pinned === true,
    pinned_reason: item.pinned_reason || null,
    listed_trading_days: listingCheck.listed_trading_days,
    ipo_date: item.ipo_date || null,
    scanner_depth: depthCfg.depth,
    alpha_validation_level: depthCfg.alpha_validation_level,
    validation_layer: validationLayer,
    trend_score: trend.score,
    tape_heat_score: tapeHeat.score,
    sentiment_score: newsSentiment.used ? newsSentiment.score : null,
    news_sentiment_score: newsSentiment.used ? newsSentiment.score : null,
    news_sentiment_source: newsSentiment.used ? newsSentiment.source : null,
    legacy_sentiment_score: sentiment.score,
    risk_score: risk.score,
    risk_breakdown: risk.risk_breakdown,
    final_score: finalScore,
    final_score_raw: baseSignalScore,
    base_signal_score: baseSignalScore,
    score_contract: contractProvenance(scoreContract),
    scan_mode: modePatch.scan_mode,
    mode_score: modePatch.mode_score,
    rank_score: modePatch.rank_score,
    score_components: modePatch.score_components || null,
    value_score_components: modePatch.value_score_components || null,
    value_meta: modePatch.value_meta || null,
    value_fallback: modePatch.value_fallback || false,
    value_fallback_degraded: modePatch.value_fallback_degraded || false,
    quality_adjusted:
      finalScore !== baseSignalScore ||
      alpha_stability_weight < 0.999 ||
      dataQualityWeight < 0.999 ||
      factorHealthWeight !== 1 ||
      regimeWeight !== 1 ||
      liquidityWeight !== 1,
    alpha_scanner,
    alpha_stability_score,
    alpha_stability_weight: round(alpha_stability_weight, 4),
    signal: signal.action,
    close: round(indicators.close, 2),
    volume_ratio: round(indicators.volume_ratio, 4),
    recent_return_5d: round(indicators.recent_return_5d, 4),
    source: resolved.source || "unknown",
    data_quality: resolved.quality || null,
    confidence: {
      score: Number.isFinite(qualityScore) ? Math.round(qualityScore) : SCANNER_QUALITY_NEUTRAL_SCORE,
      level: qualityLevel(qualityScore),
      weight: round(dataQualityWeight, 4)
    },
    data_quality_weight: round(dataQualityWeight, 4),
    factor_diagnostics: factorDiag,
    factor_orientation: factor_orientation || null,
    oriented_signal: oriented_signal ?? null,
    rank_ic: factorDiag.rank_ic ?? factor_orientation?.rank_ic ?? null,
    rank_ic_raw: factor_orientation?.rank_ic_raw ?? factorDiag.rank_ic_raw ?? null,
    inverted: factor_orientation?.inverted === true,
    orientation_unstable: factor_orientation?.orientation_unstable === true,
    rank_ic_downweight: rankIcDownweight < 1 ? round(rankIcDownweight, 4) : null,
    factor_acceptance: factorAcceptance,
    factor_gate_tier: factorHardReject ? "hard_reject" : factorSoftReject ? "soft_reject" : "accepted",
    factor_hard_reject: factorHardReject,
    factor_soft_reject: factorSoftReject,
    research_quality_score: researchQuality.score,
    research_quality_components: researchQuality.components,
    research_confidence: researchConfidence,
    ...(multimodal_snapshot ? { alpha_multimodal: multimodal_snapshot } : {}),
    factor_health_weight: round(factorHealthWeight, 4),
    legacy_research_multipliers_deprecated: true,
    regime_weight: round(regimeWeight, 4),
    liquidity_weight: round(liquidityWeight, 4),
    market_regime: marketRegime.overall || marketRegime,
    style_regime_match: styleRegimeMatch,
    regime_probs: Number.isFinite((marketRegime.overall || marketRegime)?.bull_prob)
      ? {
          bull_prob: round((marketRegime.overall || marketRegime).bull_prob, 4),
          sideways_prob: round((marketRegime.overall || marketRegime).sideways_prob, 4),
          high_vol_prob: round((marketRegime.overall || marketRegime).high_vol_prob, 4)
        }
      : null,
    candidate,
    candidate_type: candidateType,
    watch_level: watchLevel,
    primary_reasons: primaryReasons,
    primary_risks: primaryRisks,
    score_breakdown: scoreBreakdown,
    weighted_score_components: weightedScoreComponents,
    risk_reasons: risk.reasons,
    checks: {
      trend: trend.checks,
      sentiment: tapeHeat.checks,
      trend_score_components: trend.score_components,
      tape_heat_score_components: tapeHeat.score_components
    },
    indicators: {
      close: round(indicators.close, 4),
      atr: round(indicators.atr, 4),
      atr_pct: atrPct != null ? round(atrPct, 6) : null,
      ema5: round(indicators.ema5, 4),
      ema20: round(indicators.ema20, 4),
      ema60: round(indicators.ema60, 4),
      macd_histogram: round(indicators.macd_histogram, 6),
      volatility: round(indicators.volatility, 6),
      turnover: round(indicators.turnover, 2)
    }
  };
}

async function scanOne(item, dataOpts = {}) {
  const resolved = await resolveSymbolDataAsync(item.symbol, SCAN_DAYS, { useCase: "scan", ...dataOpts });
  return buildScanRow(item, resolved, {});
}

async function fetchResolvedForItem(item, scanDays = SCAN_DAYS, dataOpts = {}) {
  try {
    const resolved = await resolveSymbolDataAsync(item.symbol, scanDays, { useCase: "scan", ...dataOpts });
    return { item, resolved, error: null };
  } catch (e) {
    return { item, resolved: null, error: e.message || String(e) };
  }
}

async function scanOneSafe(item) {
  try {
    return await Promise.resolve().then(() => scanOne(item));
  } catch (e) {
    return skippedScanRow(item, e.message || String(e), "error");
  }
}

function sortByFinalScore(rows) {
  return [...rows].sort((a, b) => {
    if ((b.final_score || 0) !== (a.final_score || 0)) return (b.final_score || 0) - (a.final_score || 0);
    if ((b.final_score_raw || 0) !== (a.final_score_raw || 0)) return (b.final_score_raw || 0) - (a.final_score_raw || 0);
    if ((b.confidence?.score || 0) !== (a.confidence?.score || 0)) {
      return (b.confidence?.score || 0) - (a.confidence?.score || 0);
    }
    return (b.trend_score || 0) - (a.trend_score || 0);
  });
}

function buildScanPayload(results, topN = null, universeMeta = null, detailLevel = DEFAULT_DETAIL_LEVEL, options = {}) {
  const filters = options.filters || resolveScanFilters(options);
  let validResults = applyScanFilters(results, filters);
  const neutralCfg = config.scanner?.neutralization || {};
  if (config.scanner?.neutralize_enabled) {
    validResults = applyCrossSectionNeutralization(validResults, neutralCfg);
    if (universeMeta) {
      universeMeta.neutralization_applied = true;
      const warned = validResults.filter((r) => r.neutralization?.warnings?.length);
      if (warned.length) {
        universeMeta.neutralization_fallback = warned[0].neutralization.warnings;
      }
    }
  }
  const sortBy = options.sortBy || config.scanner?.sort_by || "final_score";
  const worldLensActive = validResults.some((r) => Number(r.worldlens_weight_applied) > 0);
  const decisionSort = (rows) => [...rows].sort((a, b) =>
    Number(b.decision_rank_score || 0) - Number(a.decision_rank_score || 0)
      || Number(b.final_score || 0) - Number(a.final_score || 0));
  const candidates = worldLensActive
    ? decisionSort(validResults.filter((r) => r.candidate))
    : sortScanRows(validResults.filter((r) => r.candidate), sortBy);
  const ranked = worldLensActive ? decisionSort(validResults) : sortScanRows(validResults, sortBy);
  const limit = Number.isInteger(topN) && topN > 0 ? topN : DEFAULT_OUTPUT_ROWS;
  const outputRows = ranked.slice(0, limit);
  const skippedRows = results.filter((r) => r.skipped).slice(0, DEFAULT_SKIPPED_ROWS);
  const rowMapper = detailLevel === "compact" ? toCompactResultRow : toDetailedResultRow;

  const qualityPenalty = getActiveQualityPenaltyProfile();
  return {
    banner: SCANNER_BANNER,
    advice: SCANNER_ADVICE,
    generated_at: new Date().toISOString(),
    universe: "a_share_main_board_non_tech_market_v2",
    universe_meta: universeMeta,
    quality_penalty: qualityPenalty,
    output_file: path.basename(SCANNER_RESULTS_PATH),
    detail_level: detailLevel,
    scan_mode: universeMeta?.scan_mode || config.scanner?.mode || "default",
    sort_by: worldLensActive ? "decision_rank_score" : sortBy,
    worldlens_activation_status: validResults.find((r) => r.worldlens_activation_status)?.worldlens_activation_status || "unavailable",
    filters_applied: filters,
    candidates: candidates.slice(0, limit).map(rowMapper),
    results: outputRows.map(rowMapper),
    skipped: skippedRows.map((r) => ({
      symbol: r.symbol,
      name: r.name,
      reason: r.reason,
      source: r.source
    })),
    summary: {
      scanned: results.length,
      valid: validResults.length,
      candidates: candidates.length,
      rejected_factor_count: results.filter(
        (r) =>
          r.factor_hard_reject ||
          r.factor_soft_reject ||
          (r.skipped && String(r.reason || "").startsWith("factor_rejected"))
      ).length,
      current_regime: universeMeta?.market_regime?.overall?.regime || universeMeta?.market_regime?.regime || null,
      regime_probs: Number.isFinite(universeMeta?.market_regime?.overall?.bull_prob)
        ? {
            bull_prob: round(universeMeta.market_regime.overall.bull_prob, 4),
            sideways_prob: round(universeMeta.market_regime.overall.sideways_prob, 4),
            high_vol_prob: round(universeMeta.market_regime.overall.high_vol_prob, 4)
          }
        : Number.isFinite(universeMeta?.market_regime?.bull_prob)
          ? {
              bull_prob: round(universeMeta.market_regime.bull_prob, 4),
              sideways_prob: round(universeMeta.market_regime.sideways_prob, 4),
              high_vol_prob: round(universeMeta.market_regime.high_vol_prob, 4)
            }
          : null,
      regime_hints: universeMeta?.market_regime
        ? regimeScanHints(universeMeta.market_regime.overall || universeMeta.market_regime)
        : [],
      strongest_trend: rowMapper(topBy(validResults, "trend_score")),
      strongest_sentiment: rowMapper(topBy(validResults, "news_sentiment_score")),
      top5: ranked.slice(0, 5).map(rowMapper)
    },
    recommendations: buildRecommendations(ranked.slice(0, limit)),
    restrictions: [
      "No real trading",
      "No broker API",
      "No API keys",
      "No leverage",
      "No short selling",
      "Main-board non-technology stock pool only"
    ]
  };
}

function toCompactResultRow(row) {
  if (!row) return null;
  const fa = row.factor_acceptance || {};
  const breakdown = row.score_breakdown || buildScoreBreakdown(row);
  return {
    symbol: row.symbol,
    name: row.name,
    final_score: row.final_score,
    final_score_raw: row.final_score_raw,
    scan_mode: row.scan_mode,
    scanner_depth: row.scanner_depth ?? null,
    alpha_validation_level: row.alpha_validation_level ?? null,
    mode_score: row.mode_score,
    rank_score: row.rank_score,
    decision_rank_score_without_worldlens: row.decision_rank_score_without_worldlens ?? null,
    decision_rank_score: row.decision_rank_score ?? null,
    worldlens_counterfactual_decision_rank_score: row.worldlens_counterfactual_decision_rank_score ?? null,
    worldlens_component: row.worldlens_component ?? null,
    worldlens_weight_applied: row.worldlens_weight_applied ?? 0,
    worldlens_activation_status: row.worldlens_activation_status ?? "unavailable",
    worldlens: row.worldlens ?? null,
    quality_adjusted: !!row.quality_adjusted,
    trend_score: row.trend_score,
    tape_heat_score: row.tape_heat_score,
    news_sentiment_score: row.news_sentiment_score,
    risk_score: row.risk_score,
    signal: row.signal,
    close: row.close,
    volume_ratio: row.volume_ratio,
    recent_return_5d: row.recent_return_5d,
    source: row.source,
    data_quality_score: row.data_quality?.score ?? null,
    confidence_score: row.confidence?.score ?? null,
    confidence_level: row.confidence?.level ?? "unknown",
    factor_health: row.factor_diagnostics?.factor_health ?? "unknown",
    factor_orientation: row.factor_orientation ?? null,
    oriented_signal: row.oriented_signal ?? null,
    rank_ic: row.rank_ic ?? null,
    rank_ic_raw: row.rank_ic_raw ?? null,
    inverted: row.inverted === true,
    orientation_unstable: row.orientation_unstable === true,
    rank_ic_downweight: row.rank_ic_downweight ?? null,
    factor_acceptance: fa.accepted ?? null,
    factor_acceptance_reasons: fa.rejection_reasons ?? null,
    research_quality_score: row.research_quality_score ?? null,
    research_quality_components: row.research_quality_components ?? null,
    research_confidence: row.research_confidence ?? null,
    score_components: row.score_components ?? null,
    value_score_components: row.value_score_components ?? null,
    market_regime: row.market_regime ?? null,
    regime_probs: row.regime_probs ?? null,
    style_regime_match: row.style_regime_match ?? null,
    score_breakdown: breakdown,
    weighted_score_components:
      row.weighted_score_components ?? breakdown.weighted_score_components ?? null,
    score_contract: row.score_contract ?? breakdown.score_contract ?? null,
    candidate_type: row.candidate_type ?? null,
    watch_level: row.watch_level ?? null,
    early_signal_score: row.early_signal_score ?? null,
    chase_risk_score: row.chase_risk_score ?? null,
    chase_risk_level: row.chase_risk_level ?? null,
    candidate_stage: row.candidate_stage ?? null,
    pool_context: row.pool_context ?? null,
    realtime_overlay_score: row.realtime_overlay_score ?? null,
    attention_score: row.attention_score ?? null,
    realtime_overlay: row.realtime_overlay
      ? {
          included_in_alpha: false,
          quote_status: row.realtime_overlay.quote_status ?? null,
          quote_source: row.realtime_overlay.quote_source ?? null,
          intraday_return_pct: row.realtime_overlay.intraday_return_pct ?? null,
          is_limit_up_or_near_limit: row.realtime_overlay.is_limit_up_or_near_limit ?? null,
          quote_blind: row.quote_blind === true
        }
      : null,
    price_distance_from_ema20: row.price_distance_from_ema20 ?? null,
    sector_heat: row.sector_heat ?? null,
    watchlist_pinned: row.watchlist_pinned === true,
    pinned_reason: row.pinned_reason ?? null,
    primary_reasons: row.primary_reasons ?? null,
    primary_risks: row.primary_risks ?? null,
    data_quality_weight: row.data_quality_weight ?? row.confidence?.weight ?? null,
    regime_weight: row.regime_weight ?? null,
    liquidity_weight: row.liquidity_weight ?? null,
    candidate: row.candidate,
    alpha_stability_score: row.alpha_stability_score ?? null,
    alpha_validation_level: row.alpha_validation_level ?? null,
    validation_layer: row.validation_layer ?? null,
    mm_alpha_fused: row.alpha_multimodal?.fused ?? null
  };
}

function toDetailedResultRow(row) {
  if (!row) return null;
  return {
    ...toCompactResultRow(row),
    recommendation: {
      watch_level: row.watch_level || resolveWatchLevel(row),
      watch_reasons: row.primary_reasons || buildWatchReasons(row),
      cautions: row.primary_risks || buildCautions(row),
      candidate_type: row.candidate_type || null
    },
    confidence: row.confidence || null,
    factor_diagnostics: row.factor_diagnostics || null,
    data_quality: row.data_quality || null,
    checks: row.checks || null,
    indicators: row.indicators || null,
    alpha_scanner: row.alpha_scanner || null,
    alpha_stability_score: row.alpha_stability_score ?? null,
    alpha_stability_weight: row.alpha_stability_weight ?? null,
    alpha_research_bundle: row.alpha_research_bundle || null,
    alpha_multimodal: row.alpha_multimodal || null
  };
}

function buildWatchReasons(row) {
  const reasons = [];
  if (row?.watchlist_pinned) reasons.push("自选股强制纳入扫描池");
  if (row?.candidate_type) {
    const typeLabels = {
      trend_breakout: "趋势突破型候选",
      volume_price_momentum: "量价动量型候选",
      pullback_watch: "趋势回踩观察",
      value_quality: "价值质量型候选",
      tech_momentum: "科技动量型候选",
      low_vol_stable: "低波动稳健型",
      reversal_candidate: "反转观察型",
      weak_candidate: "弱信号观察"
    };
    if (typeLabels[row.candidate_type]) reasons.push(typeLabels[row.candidate_type]);
  }
  if (row?.confidence?.level === "high") reasons.push("数据质量与置信度高，排序可信度较好");
  if (row?.confidence?.level === "medium") reasons.push("数据质量中等，可结合更多确认信号");
  if (row?.factor_diagnostics?.factor_health === "strong") reasons.push("因子健康度强，信号历史有效性较好");
  if (row?.factor_diagnostics?.factor_health === "good") reasons.push("因子健康度良好，可作为趋势信号加权");
  if (row?.checks?.trend?.ema20_gt_ema60) reasons.push("中期趋势为多头结构（EMA20 > EMA60）");
  if (row?.checks?.trend?.close_gt_ema20) reasons.push("价格站上 EMA20");
  if (row?.checks?.trend?.macd_histogram_gt_0) reasons.push("MACD 柱体为正");
  if (Number.isFinite(row?.tape_heat_score) && row.tape_heat_score >= 65) reasons.push("量价热度强");
  else if (row?.checks?.sentiment?.volume_ratio_gt_1_5) reasons.push("量比放大，成交活跃");
  if (row?.checks?.sentiment?.recent_return_5d_gt_3pct) reasons.push("近5日动量较强");
  if (row?.checks?.sentiment?.volatility_not_high) reasons.push("波动处于可控区间");
  if (Number.isFinite(row?.news_sentiment_score) && row.news_sentiment_score >= 58) {
    reasons.push("新闻情绪偏正");
  }
  if (!reasons.length) reasons.push("当前信号偏中性，建议继续观察");
  return reasons.slice(0, 5);
}

function buildCautions(row) {
  const cautions = [];
  if (row?.value_fallback_degraded) {
    cautions.push("价值模式基本面缺失，已降级为动量子集且置信度下调");
  }
  if (row?.confidence?.level === "low" || row?.confidence?.level === "very_low") {
    cautions.push("数据质量较低，排序结果已降权处理");
  }
  if (Array.isArray(row?.risk_reasons) && row.risk_reasons.length) {
    cautions.push(...row.risk_reasons.filter((r) => !String(r).includes("filtered")));
  }
  if (!row?.checks?.sentiment?.recent_return_5d_gt_3pct) {
    cautions.push("短期动量不强");
  }
  if (!row?.checks?.trend?.macd_histogram_gt_0) {
    cautions.push("MACD 动能尚未转强");
  }
  if (row?.factor_diagnostics?.factor_health === "weak") {
    cautions.push("因子衰减偏快，建议降低优先级");
  }
  if (Number.isFinite(row?.alpha_stability_score) && row.alpha_stability_score < 48) {
    cautions.push("滚动 IC 稳定性偏低，扫描分数已降权");
  }
  if (row?.orientation_unstable) {
    cautions.push("因子方向稳定性不足，需结合 rank_ic 复核");
  }
  return [...new Set(cautions)].slice(0, 5);
}

function buildRecommendations(rows) {
  const picked = rows.filter(Boolean).slice(0, 5);
  return picked.map((row, idx) => ({
    rank: idx + 1,
    symbol: row.symbol,
    name: row.name,
    final_score: row.final_score,
    final_score_raw: row.final_score_raw,
    signal: row.signal,
    confidence: row.confidence,
    watch_level: row.watch_level || resolveWatchLevel(row),
    candidate_type: row.candidate_type || null,
    tape_heat_score: row.tape_heat_score ?? null,
    news_sentiment_score: row.news_sentiment_score ?? null,
    trend_score: row.trend_score ?? null,
    risk_score: row.risk_score ?? null,
    inverted: row.inverted === true,
    research_quality_score: row.research_quality_score ?? null,
    rank_ic: row.rank_ic ?? null,
    close: row.close != null ? round(row.close, 2) : null,
    why: row.primary_reasons || buildWatchReasons(row),
    cautions: row.primary_risks || buildCautions(row),
    score_breakdown: row.score_breakdown || buildScoreBreakdown(row)
  }));
}

function formatChatCandidateSummary(pick) {
  const lines = [];
  const regime =
    pick.score_breakdown?.market_regime?.regime ||
    (typeof pick.market_regime === "object" ? pick.market_regime?.regime : pick.market_regime) ||
    "unknown";
  lines.push(
    `${pick.rank}. ${pick.symbol} ${pick.name}｜研究分 ${pick.final_score}｜类型 ${pick.candidate_type || "—"}｜关注 ${pick.watch_level || "—"}`
  );
  const wExplain = formatWeightedScoreExplanation(pick);
  if (wExplain) {
    lines.push(
      wExplain
        .split("\n")
        .slice(1)
        .map((l) => `   ${l}`)
        .join("\n")
    );
  } else {
    lines.push(
      `   结构：趋势 ${pick.trend_score ?? "—"} / 量价热度 ${pick.tape_heat_score ?? "—"} / 风险 ${pick.risk_score ?? "—"} / 研究质量 ${pick.research_quality_score ?? "—"}`
    );
  }
  if (Number.isFinite(pick.rank_ic)) {
    lines.push(`   因子：rank_ic=${pick.rank_ic}${pick.inverted ? "（已定向翻转）" : ""}`);
  }
  if (Number.isFinite(pick.news_sentiment_score)) {
    lines.push(`   情绪：新闻情绪 ${pick.news_sentiment_score}；量价侧 ${pick.tape_heat_score ?? "—"}`);
  } else if (Number.isFinite(pick.tape_heat_score) && pick.tape_heat_score >= 65) {
    lines.push(`   情绪：量价热度强（未启用新闻情绪）`);
  }
  lines.push(`   要点：${(pick.why || []).join("；") || "暂无"}`);
  lines.push(`   风险：${(pick.cautions || []).join("；") || "暂无明显风险提示"}`);
  lines.push(`   环境：市场体制 ${regime}（BACKTEST/RESEARCH，非投资建议）`);
  return lines.join("\n");
}

function topBy(rows, field) {
  return [...rows].sort((a, b) => (b[field] || 0) - (a[field] || 0))[0] || null;
}

async function computeRowFromFetch(bundle, scanRowOpts) {
  const { item, resolved, error } = bundle;
  if (error) return skippedScanRow(item, error, "error");
  if (!resolved) return skippedScanRow(item, "no market data", "unknown");
  try {
    return await buildScanRow(item, resolved, scanRowOpts);
  } catch (e) {
    return skippedScanRow(item, e.message || String(e), "error");
  }
}

function resolveScanConcurrency(options = {}) {
  const sc = config.scanner || {};
  const sm = (config.alpha_research && config.alpha_research.scanner) || {};
  const maxFetch = Math.max(1, Number(sc.max_fetch_concurrency ?? 16));
  const maxCompute = Math.max(1, Number(sc.max_compute_concurrency ?? 12));
  const fetchConc = Math.min(
    maxFetch,
    Math.max(1, Number(options.fetchConcurrency ?? sc.fetch_concurrency ?? sm.fetch_concurrency ?? 12))
  );
  const computeConc = Math.min(
    maxCompute,
    Math.max(1, Number(options.computeConcurrency ?? sc.compute_concurrency ?? sm.compute_concurrency ?? 8))
  );
  const metaConc = Math.min(
    maxFetch,
    Math.max(1, Number(sc.prefetch_meta_concurrency ?? sm.prefetch_meta_concurrency ?? fetchConc))
  );
  const pipelineEnabled = options.pipelineEnabled ?? sc.pipeline_enabled !== false;
  return { fetchConc, computeConc, metaConc, pipelineEnabled };
}

async function runMarketScan(options = {}) {
  const ar = config.alpha_research || {};
  const sm = ar.scanner || {};
  const scanMode = String(options.scanMode || config.scanner?.mode || "default").toLowerCase();
  const sortBy = options.sortBy || config.scanner?.sort_by || "final_score";
  const scanFilters = resolveScanFilters(options);
  const depthCfg = resolveScanDepth(options);
  const { fetchConc, computeConc, metaConc, pipelineEnabled } = resolveScanConcurrency(options);
  const alphaBundleConc = Math.min(6, Math.max(1, Number(sm.alpha_bundle_concurrency ?? 3)));
  const scanStartedAt = Date.now();

  const effectiveMaxSymbols =
    Number.isInteger(options.maxSymbols) && options.maxSymbols > 0
      ? options.maxSymbols
      : getDefaultMaxSymbols();
  const resolvedPool = await resolveStockPool({
    ...options,
    useCase: options.useCase || "scan",
    maxSymbols: effectiveMaxSymbols
  });
  const pool = resolvedPool.pool;
  const universeMeta = {
    ...resolvedPool.meta,
    scanned_count: pool.length,
    max_symbols: effectiveMaxSymbols,
    quality_penalty_profile: getActiveQualityPenaltyProfileName(),
    scan_mode: scanMode,
    scanner_depth: depthCfg.depth,
    alpha_validation_level: depthCfg.alpha_validation_level,
    sort_by: sortBy,
    filters: scanFilters,
    ...(options.priceMax ? { price_max_filter: options.priceMax } : {}),
    scan_performance: {
      fetch_concurrency: fetchConc,
      compute_concurrency: computeConc,
      alpha_bundle_concurrency: alphaBundleConc,
      prefetch_meta_concurrency: metaConc,
      pipeline_enabled: pipelineEnabled,
      fast_scan_config: sm.fast_scan === true,
      fast_scan_override:
        Object.prototype.hasOwnProperty.call(options, "fastScan") ? !!options.fastScan : null
    },
    score_contract: contractProvenance(scannerScoreContract())
  };

  const scanRowOpts = { scanMode, ...depthCfg, fastScan: resolveEffectiveFastScan(options, depthCfg, sm) };
  if (options.filterRules || options.filter_rules) {
    scanRowOpts.filterRules = options.filterRules || options.filter_rules;
  }
  if (Object.prototype.hasOwnProperty.call(options, "requireVolumeSurprise")) {
    scanRowOpts.requireVolumeSurprise = options.requireVolumeSurprise;
  } else if (Object.prototype.hasOwnProperty.call(options, "require_volume_surprise")) {
    scanRowOpts.requireVolumeSurprise = options.require_volume_surprise;
  }
  const effectiveScanDays = resolveScanFetchDays(SCAN_DAYS);
  universeMeta.scan_days = effectiveScanDays;

  const dataFetchOpts = buildDataFetchOptions(options);
  const sourceMeta = resolveSourceMeta(options);
  universeMeta.selected_source = sourceMeta.selected_source;
  universeMeta.source_origin = sourceMeta.source_origin;
  console.log(
    `selected_source=${sourceMeta.selected_source} source_origin=${sourceMeta.source_origin} bulk_snapshot_preference=${sourceMeta.selected_source}`
  );

  const layerCfg = resolveLayeredScanConfig(options);
  const layeredScanEnabled = layerCfg.enabled && options.layeredScan !== false;
  if (layeredScanEnabled) {
    scanRowOpts.validationLayer = LAYER_LITE;
    universeMeta.layered_scan = layerCfg;
  }

  const styleBenchmarks = resolveStyleBenchmarks();
  const primaryBenchmark = config.regime_gate?.benchmark_symbol || "000001.SZ";
  const benchmarkItems = styleBenchmarks.map((b, idx) => ({
    ...b,
    primary: b.symbol === primaryBenchmark || idx === 0
  }));
  const benchmarkFetchPromise = Promise.all(
    benchmarkItems.map((b) =>
      fetchResolvedForItem({ symbol: b.symbol, name: b.label || b.style }, effectiveScanDays, dataFetchOpts).then(
        (bundle) => ({ ...b, bundle })
      )
    )
  );

  const prefetchTasks = [];
  if (scanMode === "value") {
    prefetchTasks.push(
      prefetchValueFundamentals(pool.map((p) => p.symbol), metaConc).then((cache) => {
        scanRowOpts.valueCache = cache;
        const skippedCount = [...cache.values()].filter((v) => v?.skipped).length;
        if (skippedCount > 0) {
          universeMeta.value_fallback = {
            skipped_symbols: skippedCount,
            note: "PE/PB unavailable for some symbols; momentum subset used"
          };
        }
      })
    );
  }
  if (config.scanner?.neutralize_enabled) {
    prefetchTasks.push(
      prefetchSymbolMeta(pool.map((p) => p.symbol), metaConc).then((cache) => {
        scanRowOpts.symbolMetaCache = cache;
        universeMeta.neutralize_enabled = true;
      })
    );
  }

  const [, benchmarkResults] = await Promise.all([
    prefetchTasks.length ? Promise.all(prefetchTasks) : Promise.resolve(),
    benchmarkFetchPromise
  ]);

  const benchmarkRegimes = [];
  for (const entry of benchmarkResults || []) {
    const bars = entry?.bundle?.resolved?.bars || [];
    const filtered = bars.filter((b) => Number.isFinite(b.close) && Number.isFinite(b.volume));
    const regime =
      filtered.length >= 30 ? resolveCompositeRegimeFromBars(filtered) : { regime: "unknown" };
    benchmarkRegimes.push({
      symbol: entry.symbol,
      style: entry.style,
      label: entry.label,
      primary: entry.primary === true,
      regime
    });
  }
  const marketRegime = resolveMultiBenchmarkRegime(benchmarkRegimes);
  scanRowOpts.marketRegime = marketRegime;
  universeMeta.market_regime = marketRegime;
  universeMeta.watchlist_pinned = universeMeta.funnel?.watchlist_pinned || config.scanner?.watchlist_symbols || [];
  universeMeta.pinned_reasons = universeMeta.funnel?.pinned_reasons || null;

  let results;
  let fetched;
  let pipelineTiming = null;

  if (pipelineEnabled) {
    const pipelineOut = await runScanPipeline(pool, {
      fetch: (item) => fetchResolvedForItem(item, effectiveScanDays, dataFetchOpts),
      compute: (bundle) => computeRowFromFetch(bundle, scanRowOpts)
    }, { fetchConcurrency: fetchConc, computeConcurrency: computeConc });
    results = pipelineOut.results;
    fetched = pipelineOut.bundles;
    pipelineTiming = pipelineOut.timing;
  } else {
    const limitFetch = pLimit(fetchConc);
    const limitCompute = pLimit(computeConc);
    fetched = await Promise.all(
      pool.map((item) => limitFetch(() => fetchResolvedForItem(item, effectiveScanDays, dataFetchOpts)))
    );
    results = await Promise.all(
      fetched.map((bundle) => limitCompute(() => computeRowFromFetch(bundle, scanRowOpts)))
    );
  }

  const barCache = new Map();
  for (const entry of benchmarkResults || []) {
    if (entry?.bundle?.resolved?.bars?.length) {
      barCache.set(entry.symbol, entry.bundle.resolved);
    }
  }
  for (const bundle of fetched) {
    if (!bundle) continue;
    const { item, resolved } = bundle;
    if (resolved && Array.isArray(resolved.bars) && resolved.bars.length) {
      barCache.set(item.symbol, resolved);
    }
  }

  if (pipelineTiming) {
    universeMeta.scan_performance.pipeline_timing = pipelineTiming;
    universeMeta.scan_performance.wall_ms = Date.now() - scanStartedAt;
  }

  if (layeredScanEnabled) {
    universeMeta.scan_performance.layered_scan = {
      enabled: true,
      factor_diagnostics_top_k: layerCfg.factor_diagnostics_top_k,
      full_validation_top_k: layerCfg.full_validation_top_k,
      deferred_until_signal_stages: true
    };
  } else {
    for (const row of results) {
      if (!row.skipped && !row.validation_layer) row.validation_layer = LAYER_FULL;
    }
  }

  if (
    String(sm.mode || "").toLowerCase() === "full" &&
    Number(sm.full_top_k) > 0 &&
    !layeredScanEnabled
  ) {
    const research = require("./research");
    const validSorted = sortScanRows(results.filter((r) => !r.skipped), sortBy);
    const k = Math.min(8, Math.max(1, Number(sm.full_top_k)));
    const tops = validSorted.slice(0, k);
    const limitAlpha = pLimit(alphaBundleConc);
    await Promise.all(
      tops.map((vs) =>
        limitAlpha(async () => {
          const row = results.find((r) => r.symbol === vs.symbol && !r.skipped);
          if (!row) return;
          const resolved = barCache.get(vs.symbol);
          if (!resolved) {
            row.alpha_research_bundle = { error: "missing_cached_bars" };
            return;
          }
          try {
            const b = (resolved.bars || []).filter((x) => Number.isFinite(x.close) && Number.isFinite(x.volume));
            const { factorInput: fi } = await buildFactorInputForScanner(vs, b);
            row.alpha_research_bundle = research.runAlphaResearchBundle(b, fi, {
              forward_horizon: Number(ar.forward_horizon || 5),
              config: ar
            });
          } catch (e) {
            row.alpha_research_bundle = { error: e.message };
          }
        })
      )
    );
  }

  const detailLevel = options.detailLevel === "compact" ? "compact" : DEFAULT_DETAIL_LEVEL;
  const itemBySymbol = {};
  for (const p of pool) {
    if (p?.symbol) itemBySymbol[p.symbol] = p;
  }
  const { augmentRowsWithSignalStages, applyScanDisplaySemanticsToRows } = require("./scanner_signal_stages");
  results = augmentRowsWithSignalStages(results, { barCache, itemBySymbol });

  if (layeredScanEnabled) {
    const liteSorted = sortScanRows(results.filter((r) => !r.skipped), sortBy);
    const { factorSyms, fullSyms } = pickSymbolsForLayer(liteSorted, layerCfg);
    const bundleBySym = new Map();
    for (const bundle of fetched || []) {
      if (bundle?.item?.symbol) bundleBySym.set(bundle.item.symbol, bundle);
    }
    const upgradeTargets = [];
    for (const row of results) {
      if (row.skipped) {
        row.validation_layer = LAYER_LITE;
        continue;
      }
      const targetLayer = resolveValidationLayer(row.symbol, factorSyms, fullSyms);
      row.validation_layer = targetLayer;
      if (targetLayer !== LAYER_LITE) {
        upgradeTargets.push({ symbol: row.symbol, layer: targetLayer });
      }
    }
    const limitUpgrade = pLimit(computeConc);
    await Promise.all(
      upgradeTargets.map(({ symbol, layer }) =>
        limitUpgrade(async () => {
          const bundle = bundleBySym.get(symbol);
          if (!bundle?.resolved) return;
          const idx = results.findIndex((r) => r.symbol === symbol && !r.skipped);
          if (idx < 0) return;
          try {
            results[idx] = await buildScanRow(bundle.item, bundle.resolved, {
              ...scanRowOpts,
              validationLayer: layer
            });
            results[idx].validation_layer = layer;
          } catch (e) {
            results[idx].validation_layer = LAYER_LITE;
            results[idx].layer_upgrade_error = e.message || String(e);
          }
        })
      )
    );
    results = augmentRowsWithSignalStages(results, { barCache, itemBySymbol });
    if (universeMeta.scan_performance?.layered_scan) {
      universeMeta.scan_performance.layered_scan = {
        ...universeMeta.scan_performance.layered_scan,
        factor_diagnostics_count: factorSyms.size,
        full_validation_count: fullSyms.size,
        lite_screen_count: results.filter((r) => r.validation_layer === LAYER_LITE && !r.skipped).length,
        early_signal_union: true
      };
    }
  }

  const deepScanCount =
    universeMeta.funnel?.deep_scan_count ??
    universeMeta.scanned_count ??
    results.filter((r) => !r?.skipped).length;

  const { applyRealtimeOverlayToScanResults } = require("./realtime_overlay");
  const overlayMeta = await applyRealtimeOverlayToScanResults(results, {
    barCache,
    itemBySymbol,
    marketRegime: universeMeta.market_regime,
    deep_scan_size: deepScanCount,
    realtime_overlay: options.realtime_overlay ?? options.realtimeOverlay ?? config.scanner?.realtime_overlay
  });
  if (universeMeta.scan_performance) {
    universeMeta.scan_performance.realtime_overlay = overlayMeta;
  }
  universeMeta.realtime_overlay = overlayMeta;

  results = applyScanDisplaySemanticsToRows(results);

  const ecologyCfg = config.scanner?.market_ecology || {};
  let marketEcology = null;
  let strategyRouter = null;
  if (ecologyCfg.enabled !== false) {
    const { buildMarketEcology, buildStrategyRouter } = require("./research/market_ecology");
    const worldlensContext = fetchDecisionContext({ date: new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" }) });
    marketEcology = buildMarketEcology(results, {
      market_regime: universeMeta.market_regime,
      worldlens_context: worldlensContext,
      minimum_usable_rows: ecologyCfg.minimum_usable_rows,
      as_of: new Date().toISOString()
    });
    strategyRouter = buildStrategyRouter(marketEcology, {
      market_regime: universeMeta.market_regime
    });
    try {
      const { persistEcologySnapshot } = require("./research/ecology_snapshot_store");
      persistEcologySnapshot(marketEcology, strategyRouter);
    } catch (error) {
      marketEcology.snapshot_persistence = { status: "failed", reason: error.message || String(error) };
    }
    universeMeta.market_ecology = {
      schema: marketEcology.schema,
      state: marketEcology.state,
      confidence: marketEcology.confidence,
      mode: marketEcology.mode
    };
  }

  const {
    annotateRowsWithDualPool,
    buildDualPoolScanContext
  } = require("./research/dual_pool_orchestrator");
  const dualPoolEvidence = new Map(
    [...barCache.entries()].map(([symbol, resolved]) => [
      symbol,
      {
        history_rows: Array.isArray(resolved?.bars) ? resolved.bars.length : 0
      }
    ])
  );
  const dualPoolAnnotated = annotateRowsWithDualPool(results, {
    as_of: new Date().toISOString().slice(0, 10),
    evidence_by_symbol: dualPoolEvidence
  });
  results = dualPoolAnnotated.rows;
  // This is a post-filter ranking overlay. It never changes final_score, candidate eligibility,
  // Alpha gates, chase-risk checks, or any hard rejection.
  results = annotateScannerRows(results);

  let payload = buildScanPayload(results, options.topN || null, universeMeta, detailLevel, {
    filters: scanFilters,
    sortBy,
    priceMax: options.priceMax
  });
  payload.market_ecology = marketEcology;
  payload.strategy_router = strategyRouter;
  payload.dual_pool = buildDualPoolScanContext(payload, dualPoolAnnotated, {
    as_of: new Date().toISOString().slice(0, 10),
    opportunity_limit: options.opportunity_pool_limit ?? options.opportunityPoolLimit ?? 30
  });
  universeMeta.dual_pool = {
    schema: payload.dual_pool.schema,
    as_of: payload.dual_pool.as_of,
    core: payload.dual_pool.core,
    counts: payload.dual_pool.counts
  };
  payload.universe_meta = universeMeta;

  const deferN = Number(sm.defer_cross_section_over_symbols);
  const skipCrossSection =
    options.skip_cross_section === true ||
    !sm.cross_section ||
    (Number.isFinite(deferN) && deferN > 0 && pool.length > deferN);

  if (universeMeta.scan_performance) {
    universeMeta.scan_performance.cross_section_skipped = skipCrossSection && !!sm.cross_section;
  }

  if (!skipCrossSection) {
    try {
      const cross = require("./research/cross_section");
      payload.summary.cross_section = await cross.buildCrossScanPanelFromResults(results, {
        horizon: Number(ar.forward_horizon || 5),
        max_symbols: Number(sm.cross_section_max_symbols || 40),
        scan_days: SCAN_DAYS
      });
    } catch (e) {
      payload.summary.cross_section = { usable: false, error: e.message };
    }
  } else if (sm.cross_section) {
    payload.summary.cross_section = {
      usable: false,
      skipped: true,
      reason: "deferred_for_speed",
      symbol_count: pool.length,
      threshold: Number.isFinite(deferN) ? deferN : null
    };
  }

  const { enrichScanPayloadWithTiers, formatScanTopReport } = require("./scanner_tiers");
  payload = enrichScanPayloadWithTiers(payload, results, {
    topN: options.topN || null,
    detailLevel,
    scanTopMode: Number.isInteger(options.topN) && options.topN > 0,
    scanner_depth: depthCfg.depth,
    alpha_validation_level: depthCfg.alpha_validation_level,
    riskThresholds: resolveRiskThresholds(options),
    researchQueueLimit: options.research_queue_limit ?? options.researchQueueLimit ?? 5
  });
  payload.scan_report_text = formatScanTopReport(payload);
  const pitUniverse = options.pitUniverse || options.pit_universe || options.pitUniverses || options.pit_universes;
  if (pitUniverse) {
    payload.score_contract_pit_comparison = compareScoreContractOnPitUniverse({
      universe: pitUniverse,
      rows: results,
      candidate_weights: options.candidateScoreWeights || options.candidate_score_weights,
      contract: scannerScoreContract()
    });
  }

  if (options.write !== false) {
    writeJsonAtomic(SCANNER_RESULTS_PATH, payload);
  }
  return payload;
}

function readLatestScanResults() {
  if (!fs.existsSync(SCANNER_RESULTS_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(SCANNER_RESULTS_PATH, "utf8"));
  } catch (_) {
    return null;
  }
}

module.exports = {
  SCANNER_RESULTS_PATH,
  SCANNER_BANNER,
  SCANNER_ADVICE,
  getStockPool,
  getStockPoolAsync,
  resolveStockPool,
  runMarketScan,
  readLatestScanResults,
  computeIndicators,
  scoreTrend,
  scoreTapeHeat,
  scoreNewsSentiment,
  scoreSentiment,
  scoreRisk,
  classifyCandidate,
  classifyCandidateType,
  buildScanRow,
  buildScoreBreakdown,
  buildWeightedScoreComponents,
  computeBoundedScannerScore,
  formatWeightedScoreExplanation,
  buildWatchReasons,
  buildCautions,
  resolveWatchLevel,
  formatChatCandidateSummary,
  toCompactResultRow,
  resolveScanDepth,
  resolveExplicitScanDepthLabel,
  resolveEffectiveFastScan,
  resolveRiskThresholds,
  resolveMarketRegimeForScan,
  toDetailedResultRow,
  LAYER_LITE,
  LAYER_FACTOR,
  LAYER_FULL
};
