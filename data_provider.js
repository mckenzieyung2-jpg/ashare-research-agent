/**
 * Real daily bars: AkShare Sina by default; Tencent fallback; Baostock for history.
 * Acceptable real daily bars are reused from the local daily-bar cache.
 * Intraday 60m: AkShare Sina stock_zh_a_minute(period=60); mock fallback.
 */
const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const config = require("./config.json");
const { getMockData, getSymbolData, getLatestBar } = require("./mock_data");
const { getPythonSubprocessEnv } = require("./python_subprocess_env");
const { resolvePriceSemantics, baostockAdjustFlag } = require("./price_semantics");
const tushareProvider = require("./tushare_provider");
const dailyBarCache = require("./daily_bar_cache");

const LOCAL_VENV_PYTHON = path.join(__dirname, ".venv", "bin", "python");
const PYTHON_DEFAULT_TIMEOUT_MS = 15000;
const PYTHON_MAX_BUFFER = 8 * 1024 * 1024;
const DATA_QUALITY_MIN_ACCEPT_SCORE = 75;
const DATA_QUALITY_USABLE_WITH_PENALTY = 60;
const RESEARCH_USE_CASES_NO_MOCK = new Set(["backtest", "alpha_research", "scan", "mtf"]);

const PROVIDER_FIELD_SCHEMA = {
  tushare: {
    fields: ["trade_date", "open", "high", "low", "close", "vol", "amount", "adj_factor"],
    volume: "vol * 100 shares",
    amount: "amount * 1000 CNY",
    note: "daily + adj_factor; adjusted research bars are computed as qfq"
  },
  akshare_tencent: {
    fields: ["date", "open", "high", "low", "close", "amount"],
    volume: "missing_or_optional",
    amount: "amount",
    note: "stock_zh_a_hist_tx amount is turnover (成交额), not share volume"
  },
  akshare_eastmoney: {
    fields: ["日期", "开盘", "最高", "最低", "收盘", "成交量", "成交额"],
    volume: "成交量",
    amount: "成交额"
  },
  baostock: { fields: ["date", "open", "high", "low", "close", "volume"], volume: "volume", amount: "missing" },
  akshare_sina: { fields: ["date", "open", "high", "low", "close", "volume", "amount"], volume: "volume", amount: "amount" },
  akshare_sina_60m: { fields: ["day", "open", "high", "low", "close", "volume", "amount"], volume: "volume", amount: "amount" },
  akshare_eastmoney_60m: { fields: ["时间", "开盘", "最高", "最低", "收盘", "成交量"], volume: "成交量", amount: "optional" }
};

const DEFAULT_SOURCE_PRIORITY = {
  daily: ["akshare_sina", "akshare_tencent", "baostock", "mock"],
  hourly: ["akshare_sina_60m", "mock_hourly"]
};

const CLI_SOURCE_MAP = {
  tushare: "tushare",
  sina: "akshare_sina",
  tencent: "akshare_tencent",
  eastmoney: "akshare_eastmoney",
  akshare_sina: "akshare_sina",
  akshare_tencent: "akshare_tencent",
  akshare_eastmoney: "akshare_eastmoney"
};

/** Module-level test hook: last CLI source name used by a fetch (sina/tencent/eastmoney). */
let received_source = null;

function mapCliSourceToProvider(source) {
  const s = String(source || "").trim().toLowerCase();
  return CLI_SOURCE_MAP[s] || null;
}

function mapProviderToCliSource(source) {
  const s = String(source || "").trim().toLowerCase();
  if (s === "tushare") return "tushare";
  if (s === "sina" || s === "akshare_sina") return "sina";
  if (s === "tencent" || s === "akshare_tencent") return "tencent";
  if (s === "eastmoney" || s === "akshare_eastmoney") return "eastmoney";
  return null;
}

function recordReceivedSource(source) {
  const cli = mapProviderToCliSource(source);
  if (cli) received_source = cli;
}

function resetReceivedSource() {
  received_source = null;
}

function getConfigAkshareProvider() {
  const cfg = String(config.akshare_source || "sina").toLowerCase();
  return mapCliSourceToProvider(cfg) || "akshare_sina";
}

function normalizeSymbol(symbol) {
  return String(symbol || "").toUpperCase().trim();
}

function toPlainCode(symbol) {
  const normalized = normalizeSymbol(symbol);
  return normalized.split(".")[0];
}

function toTencentCode(symbol) {
  const normalized = normalizeSymbol(symbol);
  const [code, market] = normalized.split(".");
  if (market === "SH") return `sh${code}`;
  if (market === "SZ") return `sz${code}`;
  throw new Error(`Unsupported market symbol: ${symbol}`);
}

function toSinaCode(symbol) {
  const normalized = normalizeSymbol(symbol);
  const [code, market] = normalized.split(".");
  if (market === "SH") return `sh${code}`;
  if (market === "SZ") return `sz${code}`;
  throw new Error(`Unsupported market symbol: ${symbol}`);
}

function toBaoCode(symbol) {
  const normalized = normalizeSymbol(symbol);
  const [code, market] = normalized.split(".");
  if (market === "SH") return `sh.${code}`;
  if (market === "SZ") return `sz.${code}`;
  throw new Error(`Unsupported market symbol: ${symbol}`);
}

function formatLocalYmd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function dateRange(days) {
  const end = calendarTodayYmd();
  const start = addCalendarDays(end, -Math.max(days * 2, 120));
  const toCompact = (iso) => String(iso).slice(0, 10).replace(/-/g, "");
  return { start: toCompact(start), end: toCompact(end) };
}

function resolveAllowMockFallback(options = {}) {
  if (options.allowMockFallback === true) return true;
  if (options.allowMockFallback === false) return false;
  const useCase = String(options.useCase || "").trim();
  if (useCase === "dev") return true;
  if (RESEARCH_USE_CASES_NO_MOCK.has(useCase)) return false;
  return true;
}

function approxTradingDaysBetween(isoA, isoB) {
  if (!isoA || !isoB || isoA >= isoB) return 0;
  let count = 0;
  let cur = isoA;
  while (cur < isoB) {
    cur = addCalendarDays(cur, 1);
    const dow = new Date(`${cur}T12:00:00`).getDay();
    if (dow !== 0 && dow !== 6) count += 1;
  }
  return count;
}

function buildMockFallbackBlockedResult(errors, expectedMinRows, extra = {}) {
  return {
    source: "none",
    bars: [],
    errors: [...(errors || []), "mock_fallback_blocked_for_use_case"],
    quality: {
      score: 0,
      grade: "F",
      acceptable: false,
      issues: ["all_real_providers_failed", "mock_fallback_blocked"],
      metrics: { row_count: 0, expected_min_rows: expectedMinRows }
    },
    is_mock: false,
    degraded: true,
    mock_fallback_blocked: true,
    ...extra
  };
}

function pythonCommand(options = {}) {
  if (options.preferLocalVenv !== false && fs.existsSync(LOCAL_VENV_PYTHON)) {
    return LOCAL_VENV_PYTHON;
  }
  return process.env.PYTHON || process.env.ASHARE_PYTHON || "python3";
}

function parsePythonJsonOutput(out) {
  const jsonLine = String(out || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{") && line.endsWith("}"))
    .pop();
  return JSON.parse(jsonLine || out || "{}");
}

function runPython(script, args, options = {}) {
  try {
    const out = execFileSync(pythonCommand(options), ["-c", script, ...args], {
      encoding: "utf8",
      timeout: options.timeout || PYTHON_DEFAULT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: options.maxBuffer || PYTHON_MAX_BUFFER,
      env: getPythonSubprocessEnv(options)
    });
    return parsePythonJsonOutput(out);
  } catch (error) {
    if (error && error.code === "ETIMEDOUT") {
      throw new Error(`python provider timed out after ${options.timeout || PYTHON_DEFAULT_TIMEOUT_MS}ms`);
    }
    if (error && error.code === "ENOBUFS") {
      throw new Error("python provider output exceeded maxBuffer");
    }
    throw error;
  }
}

function runPythonAsync(script, args, options = {}) {
  const exe = pythonCommand(options);
  const timeoutMs = options.timeout || PYTHON_DEFAULT_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer || PYTHON_MAX_BUFFER;
  const env = getPythonSubprocessEnv(options);

  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(exe, ["-c", script, ...args], {
      env,
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch (_) {}
      reject(new Error(`python provider timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > maxBuffer) {
        try {
          child.kill("SIGKILL");
        } catch (_) {}
        finish(reject, new Error("python provider output exceeded maxBuffer"));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      finish(reject, err);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      clearTimeout(timer);
      if (code !== 0) {
        finish(
          reject,
          new Error(stderr.trim() || `python exited with code ${code}${signal ? ` signal=${signal}` : ""}`)
        );
        return;
      }
      try {
        finish(resolve, parsePythonJsonOutput(stdout));
      } catch (e) {
        finish(reject, new Error(`python JSON parse failed: ${e.message}`));
      }
    });
  });
}

function getSourcePriorityFromConfig(kind, options = {}) {
  const useCase = String(options.useCase || "").trim();
  const profileCfg = useCase
    ? config.data_source_profiles && config.data_source_profiles[useCase] && config.data_source_profiles[useCase][kind]
    : null;
  if (Array.isArray(profileCfg) && profileCfg.length) return profileCfg;
  const cfg = config.data_source_priority && config.data_source_priority[kind];
  if (Array.isArray(cfg) && cfg.length) return cfg;
  return DEFAULT_SOURCE_PRIORITY[kind] || [];
}

function getSourcePriority(kind, options = {}) {
  const explicit = options.source ? mapCliSourceToProvider(options.source) : null;
  if (explicit) {
    if (kind === "daily") return [explicit];
    if (kind === "hourly") {
      if (explicit === "akshare_eastmoney") return ["akshare_eastmoney_60m"];
      return ["akshare_sina_60m"];
    }
  }
  const base = getSourcePriorityFromConfig(kind, options);
  if (!explicit && kind === "daily") {
    const cfgProvider = getConfigAkshareProvider();
    const firstSourceIsAkshare = String(base[0] || "").startsWith("akshare_");
    if (cfgProvider && firstSourceIsAkshare && base[0] !== cfgProvider) {
      return [cfgProvider, ...base.filter((s) => s !== cfgProvider)];
    }
  }
  return base;
}

function normalizeRows(rawRows, symbol, days) {
  const rows = normalizeRowsAll(rawRows, symbol);
  return rows.slice(-days);
}

function normalizeRowsAll(rawRows, symbol) {
  return (rawRows || [])
    .map((r) => {
      const hasVolume = r.volume != null && Number.isFinite(Number(r.volume)) && Number(r.volume) > 0;
      const hasAmount = r.amount != null && Number.isFinite(Number(r.amount));
      const hasShareVolume = hasVolume;
      const volumeSource =
        r.volume_source ||
        (hasVolume ? "provider_volume" : hasAmount ? "missing_volume_amount_only" : "missing");
      const amountSource = r.amount_source || (hasAmount ? "provider_amount" : "missing");
      const volumeUsable = hasShareVolume;
      const liquidityUsable = hasShareVolume || hasAmount;
      const liquiditySource = hasShareVolume
        ? "share_volume"
        : hasAmount
          ? "amount_turnover"
          : "missing";
      return {
        date: String(r.date).slice(0, 10),
        symbol,
        open: Number(r.open),
        high: Number(r.high),
        low: Number(r.low),
        close: Number(r.close),
        volume: hasShareVolume ? Math.round(Number(r.volume)) : 0,
        amount: hasAmount ? Number(r.amount) : null,
        volume_source: volumeSource,
        amount_source: amountSource,
        volume_usable: volumeUsable,
        liquidity_usable: liquidityUsable,
        liquidity_source: liquiditySource
      };
    })
    .filter((r) => Number.isFinite(r.open) && Number.isFinite(r.close) && r.date && r.symbol)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

function toIsoDate(ymdLike) {
  const ymd = String(ymdLike || "").slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return ymd;
  return null;
}

function dayDiff(isoA, isoB) {
  const a = new Date(`${isoA}T12:00:00Z`);
  const b = new Date(`${isoB}T12:00:00Z`);
  return Math.round((b - a) / (86400 * 1000));
}

function evaluateBarQuality(rows, options = {}) {
  const bars = Array.isArray(rows) ? rows : [];
  const expectedMinRows = Math.max(20, Number(options.expectedMinRows || 30));
  const todayIso = calendarTodayYmd();
  const issues = [];
  const metrics = {
    row_count: bars.length,
    expected_min_rows: expectedMinRows,
    latest_date: null,
    latest_age_days: null,
    latest_age_trading_days_approx: null,
    invalid_ohlc_rows: 0,
    high_less_than_low: 0,
    zero_or_negative_price_rows: 0,
    zero_volume_rows: 0,
    share_volume_zero_rows: 0,
    liquidity_missing_rows: 0,
    liquidity_usable_ratio: null,
    duplicate_date_count: 0,
    non_monotonic_date: false,
    abnormal_return_count: 0,
    max_calendar_gap_days: null
  };

  if (!bars.length) {
    return {
      score: 0,
      grade: "F",
      acceptable: false,
      issues: ["no_rows"],
      metrics
    };
  }

  let invalidOhlc = 0;
  let highLtLow = 0;
  let badPrice = 0;
  let zeroVol = 0;
  let shareVolZero = 0;
  let liquidityMissing = 0;
  let liquidityUsable = 0;
  let maxGap = 0;
  let prevDate = null;
  let prevClose = null;
  let abnormalRet = 0;
  const dateCounts = new Map();
  let nonMonotonic = false;

  for (const bar of bars) {
    const high = Number(bar.high);
    const low = Number(bar.low);
    const open = Number(bar.open);
    const close = Number(bar.close);
    const volume = Number(bar.volume || 0);

    if (Number.isFinite(high) && Number.isFinite(low) && high < low) {
      highLtLow += 1;
    }
    if (![high, low, open, close].every(Number.isFinite) || high < Math.max(open, close) || low > Math.min(open, close)) {
      invalidOhlc += 1;
    }
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0) {
      badPrice += 1;
    }
    const amount = Number(bar.amount);
    const hasAmount = Number.isFinite(amount) && amount > 0;
    const hasShareVolume = Number.isFinite(volume) && volume > 0;
    const hasLiquidity = bar.volume_usable === true || hasAmount;
    if (!hasShareVolume) shareVolZero += 1;
    if (bar.liquidity_usable === true || hasAmount) {
      liquidityUsable += 1;
    } else {
      zeroVol += 1;
      liquidityMissing += 1;
    }

    const d = toIsoDate(bar.date);
    if (d) {
      dateCounts.set(d, (dateCounts.get(d) || 0) + 1);
      if (prevDate && d < prevDate) nonMonotonic = true;
      if (d && prevDate) {
        const gap = Math.max(0, dayDiff(prevDate, d));
        if (gap > maxGap) maxGap = gap;
      }
      if (prevClose != null && prevClose > 0 && Number.isFinite(close)) {
        const ret = Math.abs((close - prevClose) / prevClose);
        if (ret > 0.25) abnormalRet += 1;
      }
      prevDate = d;
      prevClose = close;
    }
  }

  const duplicateDateCount = [...dateCounts.values()].filter((c) => c > 1).reduce((a, c) => a + (c - 1), 0);

  metrics.invalid_ohlc_rows = invalidOhlc;
  metrics.high_less_than_low = highLtLow;
  metrics.zero_or_negative_price_rows = badPrice;
  metrics.zero_volume_rows = zeroVol;
  metrics.share_volume_zero_rows = shareVolZero;
  metrics.liquidity_missing_rows = liquidityMissing;
  metrics.share_volume_usable_ratio = Number((shareVolZero > 0 ? (bars.length - shareVolZero) / bars.length : 1).toFixed(4));
  metrics.liquidity_usable_ratio = Number((liquidityUsable / Math.max(1, bars.length)).toFixed(4));
  metrics.volume_usable_ratio = metrics.liquidity_usable_ratio;
  metrics.duplicate_date_count = duplicateDateCount;
  metrics.non_monotonic_date = nonMonotonic;
  metrics.abnormal_return_count = abnormalRet;
  metrics.max_calendar_gap_days = maxGap;
  metrics.latest_date = toIsoDate(bars[bars.length - 1].date);
  if (metrics.latest_date) {
    metrics.latest_age_days = dayDiff(metrics.latest_date, todayIso);
    metrics.latest_age_trading_days_approx = approxTradingDaysBetween(metrics.latest_date, todayIso);
  }

  let score = 100;

  if (bars.length < expectedMinRows) {
    score -= Math.min(40, (expectedMinRows - bars.length) * 0.8);
    issues.push("insufficient_rows");
  }
  if (badPrice > 0) {
    score -= Math.min(30, badPrice * 4);
    issues.push("invalid_price_values");
  }
  if (highLtLow > 0) {
    score -= Math.min(20, highLtLow * 4);
    issues.push("high_less_than_low");
  }
  if (invalidOhlc > 0) {
    score -= Math.min(25, invalidOhlc * 3);
    issues.push("ohlc_inconsistency");
  }
  if (duplicateDateCount > 0) {
    score -= Math.min(20, duplicateDateCount * 2);
    issues.push("duplicate_dates");
  }
  if (nonMonotonic) {
    score -= 15;
    issues.push("non_monotonic_dates");
  }
  if (abnormalRet > 0) {
    score -= Math.min(15, abnormalRet * 2);
    issues.push("abnormal_daily_returns");
  }
  const zeroVolRatio = liquidityMissing / Math.max(1, bars.length);
  if (zeroVolRatio > 0.3) {
    score -= Math.min(20, zeroVolRatio * 35);
    issues.push("high_zero_volume_ratio");
  }
  if (metrics.liquidity_usable_ratio != null && metrics.liquidity_usable_ratio < 0.5) {
    score -= Math.min(25, (0.5 - metrics.liquidity_usable_ratio) * 40);
    issues.push("low_liquidity_usable_ratio");
  } else if (metrics.share_volume_usable_ratio != null && metrics.share_volume_usable_ratio < 0.5) {
    issues.push("share_volume_missing_amount_proxy_ok");
  }
  if (metrics.latest_date && metrics.latest_date > todayIso) {
    score -= 20;
    issues.push("latest_date_after_today");
  }
  const staleTradingDays = metrics.latest_age_trading_days_approx;
  if (staleTradingDays != null && staleTradingDays > 3) {
    score -= Math.min(25, (staleTradingDays - 3) * 4);
    issues.push("stale_latest_bar");
  } else if (metrics.latest_age_days != null && metrics.latest_age_days > 15) {
    score -= Math.min(15, (metrics.latest_age_days - 15) * 1.0);
    issues.push("stale_latest_bar_calendar");
  }
  if (maxGap > 14) {
    score -= Math.min(15, (maxGap - 14) * 0.8);
    issues.push("large_calendar_gaps");
  }

  score = Math.max(0, Math.min(100, Number(score.toFixed(2))));
  let grade = "A";
  if (score < 90) grade = "B";
  if (score < 75) grade = "C";
  if (score < 60) grade = "D";
  if (score < 40) grade = "F";

  return {
    score,
    grade,
    acceptable: score >= DATA_QUALITY_MIN_ACCEPT_SCORE,
    usable_with_penalty: score >= DATA_QUALITY_USABLE_WITH_PENALTY,
    acceptable_min_score: DATA_QUALITY_MIN_ACCEPT_SCORE,
    issues,
    metrics
  };
}

function parseHourFromDatetime(dt) {
  const m = String(dt || "").match(/(?:T|\s)(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return Number(m[1]) + Number(m[2]) / 60;
}

function evaluateIntradayQuality(rows, options = {}) {
  const bars = Array.isArray(rows) ? rows : [];
  const expectedMinRows = Math.max(16, Number(options.expectedMinRows || 24));
  const nowMs = Date.now();
  const issues = [];
  const dayMap = new Map();
  let duplicateDatetime = 0;
  let nonMonotonic = false;
  let zeroVol = 0;
  let abnormalSession = 0;
  let prevDt = null;
  const dtCounts = new Map();

  for (const bar of bars) {
    const dt = String(bar.datetime || "").slice(0, 19);
    if (!dt) continue;
    dtCounts.set(dt, (dtCounts.get(dt) || 0) + 1);
    if (prevDt && dt < prevDt) nonMonotonic = true;
    prevDt = dt;
    const day = dt.slice(0, 10);
    dayMap.set(day, (dayMap.get(day) || 0) + 1);
    const vol = Number(bar.volume || 0);
    if (!Number.isFinite(vol) || vol <= 0) zeroVol += 1;
    const hour = parseHourFromDatetime(dt);
    if (hour != null && (hour < 9.5 || hour > 15.25)) abnormalSession += 1;
  }

  duplicateDatetime = [...dtCounts.values()].filter((c) => c > 1).reduce((a, c) => a + (c - 1), 0);
  const barsPerDay = {};
  for (const [day, count] of dayMap.entries()) {
    barsPerDay[day] = count;
  }

  let latestDatetime = bars.length ? String(bars[bars.length - 1].datetime || "").slice(0, 19) : null;
  let latestAgeHours = null;
  if (latestDatetime) {
    const parsed = new Date(latestDatetime.includes("T") ? latestDatetime : latestDatetime.replace(" ", "T"));
    if (!Number.isNaN(parsed.getTime())) {
      latestAgeHours = Number(((nowMs - parsed.getTime()) / 3600000).toFixed(2));
    }
  }

  const metrics = {
    row_count: bars.length,
    expected_min_rows: expectedMinRows,
    unique_trading_days: dayMap.size,
    bars_per_day_distribution: barsPerDay,
    duplicate_datetime_count: duplicateDatetime,
    non_monotonic_datetime: nonMonotonic,
    latest_datetime: latestDatetime,
    latest_datetime_age_hours: latestAgeHours,
    zero_volume_ratio: bars.length ? Number((zeroVol / bars.length).toFixed(4)) : null,
    abnormal_session_time_count: abnormalSession
  };

  if (!bars.length) {
    return { score: 0, grade: "F", acceptable: false, issues: ["no_intraday_rows"], metrics };
  }

  let score = 100;
  if (bars.length < expectedMinRows) {
    score -= Math.min(35, (expectedMinRows - bars.length) * 0.7);
    issues.push("insufficient_intraday_rows");
  }
  if (duplicateDatetime > 0) {
    score -= Math.min(20, duplicateDatetime * 3);
    issues.push("duplicate_datetime");
  }
  if (nonMonotonic) {
    score -= 15;
    issues.push("non_monotonic_datetime");
  }
  if (metrics.zero_volume_ratio > 0.35) {
    score -= Math.min(20, metrics.zero_volume_ratio * 30);
    issues.push("high_zero_volume_ratio");
  }
  if (abnormalSession > 0) {
    score -= Math.min(10, abnormalSession);
    issues.push("abnormal_session_times");
  }
  if (latestAgeHours != null && latestAgeHours > 72) {
    score -= Math.min(20, (latestAgeHours - 72) * 0.15);
    issues.push("stale_intraday_latest_bar");
  }
  if (dayMap.size < 3) {
    score -= 10;
    issues.push("low_unique_trading_days");
  }

  score = Math.max(0, Math.min(100, Number(score.toFixed(2))));
  let grade = "A";
  if (score < 90) grade = "B";
  if (score < 75) grade = "C";
  if (score < 60) grade = "D";
  if (score < 40) grade = "F";

  return {
    score,
    grade,
    acceptable: score >= DATA_QUALITY_MIN_ACCEPT_SCORE,
    issues,
    metrics
  };
}

function normalizeIntradayRows(rawRows, symbol) {
  return (rawRows || [])
    .map((r) => ({
      datetime: String(r.datetime || r.date || "").slice(0, 19),
      symbol,
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Math.round(Number(r.volume || 0))
    }))
    .filter((r) => Number.isFinite(r.open) && Number.isFinite(r.close) && r.datetime && r.symbol)
    .sort((a, b) => (a.datetime < b.datetime ? -1 : 1));
}

function toCompactYmd(isoDate) {
  return String(isoDate).slice(0, 10).replace(/-/g, "");
}

const AKSHARE_DAILY_RANGE_SCRIPT = `
import json, sys
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare import failed: {e}"}))
    raise SystemExit(0)
source = sys.argv[1]
symbol = sys.argv[2]
tx_symbol = sys.argv[3]
start_date = sys.argv[4]
end_date = sys.argv[5]
price_semantics = sys.argv[6]
if price_semantics == "total_return":
    print(json.dumps({"ok": False, "error": "total_return requires corporate actions and cash dividends"}))
    raise SystemExit(0)
adjust = "qfq" if price_semantics == "adjusted" else ""
try:
    if source == "eastmoney":
        df = ak.stock_zh_a_hist(symbol=symbol, period="daily", start_date=start_date, end_date=end_date, adjust=adjust)
    elif source == "sina":
        df = ak.stock_zh_a_daily(symbol=tx_symbol, start_date=start_date, end_date=end_date, adjust=adjust)
    else:
        df = ak.stock_zh_a_hist_tx(symbol=tx_symbol, start_date=start_date, end_date=end_date, adjust=adjust)
    if df is None or df.empty:
        print(json.dumps({"ok": False, "error": "akshare returned empty dataframe"}))
        raise SystemExit(0)
    rows = []
    if source == "eastmoney":
        for _, row in df.iterrows():
            amt = float(row["成交额"]) if "成交额" in df.columns else None
            rows.append({
                "date": str(row["日期"])[:10],
                "open": float(row["开盘"]),
                "high": float(row["最高"]),
                "low": float(row["最低"]),
                "close": float(row["收盘"]),
                "volume": float(row["成交量"]) * 100,
                "amount": amt,
                "volume_source": "eastmoney_volume_shares",
                "volume_confidence": "reported",
                "amount_source": "eastmoney_amount" if amt is not None else "missing"
            })
    elif source == "sina":
        for _, row in df.iterrows():
            amt = float(row["amount"]) if "amount" in df.columns and row["amount"] not in (None, "") else None
            rows.append({
                "date": str(row["date"])[:10],
                "open": float(row["open"]),
                "high": float(row["high"]),
                "low": float(row["low"]),
                "close": float(row["close"]),
                "volume": float(row["volume"]),
                "amount": amt,
                "volume_source": "sina_volume",
                "volume_confidence": "reported",
                "amount_source": "sina_amount" if amt is not None else "missing"
            })
    else:
        for _, row in df.iterrows():
            vol = None
            if "volume" in df.columns:
                try:
                    vol = float(row["volume"])
                except Exception:
                    vol = None
            amt = float(row["amount"]) if "amount" in df.columns else None
            rows.append({
                "date": str(row["date"])[:10],
                "open": float(row["open"]),
                "high": float(row["high"]),
                "low": float(row["low"]),
                "close": float(row["close"]),
                "volume": vol,
                "amount": amt,
                "volume_source": "tencent_volume" if vol is not None else "missing",
                "volume_confidence": "reported" if vol is not None else "missing",
                "amount_source": "tencent_amount" if amt is not None else "missing"
            })
    print(json.dumps({"ok": True, "rows": rows, "price_semantics": price_semantics, "adjust": adjust}))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare({source}) query failed: {e}"}))
`;

function fetchAkshareRange(symbol, startCompact, endCompact) {
  const plainCode = toPlainCode(symbol);
  const tencentCode = toTencentCode(symbol);
  const source = akshareSource();
  return runPython(AKSHARE_DAILY_RANGE_SCRIPT, [source, plainCode, tencentCode, startCompact, endCompact, "raw"]);
}

function fetchAkshareRangeBySource(symbol, startCompact, endCompact, source, options = {}) {
  recordReceivedSource(source);
  const plainCode = toPlainCode(symbol);
  const tencentCode = source === "sina" ? toSinaCode(symbol) : toTencentCode(symbol);
  const pyOpts =
    source === "eastmoney" ? { ...options, eastmoneyProxy: options.eastmoneyProxy !== false } : options;
  const semantics = resolvePriceSemantics(options);
  return runPython(AKSHARE_DAILY_RANGE_SCRIPT, [source, plainCode, tencentCode, startCompact, endCompact, semantics.effective], pyOpts);
}

async function fetchAkshareRangeBySourceAsync(symbol, startCompact, endCompact, source, options = {}) {
  recordReceivedSource(source);
  const plainCode = toPlainCode(symbol);
  const tencentCode = source === "sina" ? toSinaCode(symbol) : toTencentCode(symbol);
  const pyOpts =
    source === "eastmoney" ? { ...options, eastmoneyProxy: options.eastmoneyProxy !== false } : options;
  const semantics = resolvePriceSemantics(options);
  return runPythonAsync(AKSHARE_DAILY_RANGE_SCRIPT, [source, plainCode, tencentCode, startCompact, endCompact, semantics.effective], pyOpts);
}

function fetchBaostockRange(symbol, startIso, endIso, options = {}) {
  const baoCode = toBaoCode(symbol);
  const script = `
import json, sys
try:
    import baostock as bs
except Exception as e:
    print(json.dumps({"ok": False, "error": f"baostock import failed: {e}"}))
    raise SystemExit(0)
code = sys.argv[1]
start_date = sys.argv[2]
end_date = sys.argv[3]
adjust_flag = sys.argv[4]
lg = bs.login()
if lg is None:
    print(json.dumps({"ok": False, "error": "baostock login returned None (network or service unavailable)"}))
    raise SystemExit(0)
if lg.error_code != "0":
    print(json.dumps({"ok": False, "error": f"baostock login failed: {lg.error_msg}"}))
    raise SystemExit(0)
try:
    rs = bs.query_history_k_data_plus(
        code,
        "date,open,high,low,close,volume",
        start_date=start_date,
        end_date=end_date,
        frequency="d",
        adjustflag=adjust_flag
    )
    if rs is None:
        print(json.dumps({"ok": False, "error": "baostock query returned None"}))
        raise SystemExit(0)
    rows = []
    while (rs.error_code == "0") and rs.next():
        d = rs.get_row_data()
        rows.append({
            "date": d[0],
            "open": float(d[1]),
            "high": float(d[2]),
            "low": float(d[3]),
            "close": float(d[4]),
            "volume": float(d[5]) if d[5] not in ("", None) else 0.0
        })
    if not rows:
        print(json.dumps({"ok": False, "error": "baostock returned empty rows"}))
    else:
        print(json.dumps({"ok": True, "rows": rows, "price_semantics": "adjusted" if adjust_flag == "2" else "raw", "adjustflag": adjust_flag}))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"baostock query failed: {e}"}))
finally:
    bs.logout()
`;
  const semantics = resolvePriceSemantics(options);
  return runPython(script, [baoCode, startIso, endIso, baostockAdjustFlag(semantics)], { preferLocalVenv: true, timeout: 8000 });
}

function addCalendarDays(isoDate, deltaDays) {
  const d = new Date(`${isoDate.slice(0, 10)}T12:00:00`);
  d.setDate(d.getDate() + deltaDays);
  return formatLocalYmd(d);
}

/** Local calendar YYYY-MM-DD (host timezone) for research window end defaults. */
function calendarTodayYmd() {
  return formatLocalYmd(new Date());
}

function isYmd(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || "").trim().slice(0, 10));
}

/**
 * Alpha-research date window: optional start/end; default end = calendar today;
 * optional auto_extend_end_to_latest bumps a past explicit end to today.
 */
function resolveAlphaResearchWindow(startArg, endArg) {
  const rawS = startArg != null && String(startArg).trim() !== "" ? String(startArg).trim().slice(0, 10) : "";
  const rawE = endArg != null && String(endArg).trim() !== "" ? String(endArg).trim().slice(0, 10) : "";
  if (rawS && !isYmd(rawS)) {
    throw new Error(`alpha research: invalid start_date "${startArg}" (expected YYYY-MM-DD)`);
  }
  if (rawE && !isYmd(rawE)) {
    throw new Error(`alpha research: invalid end_date "${endArg}" (expected YYYY-MM-DD)`);
  }
  const cfg = config.alpha_research || {};
  const lookback = Number(cfg.default_lookback_calendar_days || 400);
  const extend = cfg.auto_extend_end_to_latest === true;
  const today = calendarTodayYmd();

  let startDate = rawS;
  let endDate = rawE;
  if (!startDate && !endDate) {
    endDate = today;
    startDate = addCalendarDays(endDate, -lookback);
  } else if (startDate && !endDate) {
    endDate = today;
  } else if (!startDate && endDate) {
    startDate = addCalendarDays(endDate, -lookback);
  }

  const requestedEnd = endDate;
  let autoExtended = false;
  if (extend && endDate && endDate < today) {
    autoExtended = true;
    endDate = today;
  }
  if (endDate && endDate > today) {
    endDate = today;
  }
  if (startDate && endDate && startDate > endDate) {
    startDate = addCalendarDays(endDate, -lookback);
  }

  return {
    startDate,
    endDate,
    calendar_today: today,
    end_date_requested: rawE || null,
    auto_extended_end_to_latest: Boolean(autoExtended && rawE && isYmd(rawE) && rawE < today && endDate === today)
  };
}

function buildAmountVsVolumeWarning(bars, source) {
  if (!Array.isArray(bars) || !bars.length) return null;
  const { liquidityUsableRatio, shareVolumeUsableRatio } = require("./bar_liquidity");
  const liqRatio = liquidityUsableRatio(bars);
  const shareRatio = shareVolumeUsableRatio(bars);
  if (liqRatio >= 0.99) return null;
  if (source === "akshare_tencent" || shareRatio < 0.5) {
    return {
      warning: shareRatio < 0.5 && liqRatio >= 0.5 ? "share_volume_missing_use_amount_liquidity" : "volume_not_usable_for_volume_factors",
      share_volume_usable_ratio: shareRatio,
      liquidity_usable_ratio: liqRatio,
      volume_usable_ratio: liqRatio,
      source,
      note:
        source === "akshare_tencent"
          ? "Tencent exposes amount (turnover) not share volume; liquidity_usable_ratio uses amount — factors use amount proxy"
          : "Provider lacks reliable share volume; amount used when present"
    };
  }
  return null;
}

function fetchDailyBySourceName(symbol, sourceName, ctx) {
  if (sourceName === "tushare") {
    return tushareProvider.fetchDailyRange(symbol, ctx.startCompact, ctx.endCompact, {
      priceSemantics: ctx.priceSemantics.effective
    });
  }
  if (sourceName === "akshare_tencent") {
    return fetchAkshareRangeBySource(symbol, ctx.startCompact, ctx.endCompact, "tencent", { priceSemantics: ctx.priceSemantics.effective });
  }
  if (sourceName === "akshare_eastmoney") {
    return fetchAkshareRangeBySource(symbol, ctx.startCompact, ctx.endCompact, "eastmoney", { priceSemantics: ctx.priceSemantics.effective });
  }
  if (sourceName === "akshare_sina") {
    return fetchAkshareRangeBySource(symbol, ctx.startCompact, ctx.endCompact, "sina", { timeout: 20000, priceSemantics: ctx.priceSemantics.effective });
  }
  if (sourceName === "baostock") {
    return fetchBaostockRange(symbol, ctx.startIso, ctx.endIso, { priceSemantics: ctx.priceSemantics.effective });
  }
  return { ok: false, error: `unsupported daily source in priority: ${sourceName}` };
}

async function fetchDailyBySourceNameAsync(symbol, sourceName, ctx) {
  if (sourceName === "tushare") {
    return tushareProvider.fetchDailyRangeAsync(symbol, ctx.startCompact, ctx.endCompact, {
      priceSemantics: ctx.priceSemantics.effective
    });
  }
  if (sourceName === "akshare_tencent") {
    return fetchAkshareRangeBySourceAsync(symbol, ctx.startCompact, ctx.endCompact, "tencent", { priceSemantics: ctx.priceSemantics.effective });
  }
  if (sourceName === "akshare_eastmoney") {
    return fetchAkshareRangeBySourceAsync(symbol, ctx.startCompact, ctx.endCompact, "eastmoney", { priceSemantics: ctx.priceSemantics.effective });
  }
  if (sourceName === "akshare_sina") {
    return fetchAkshareRangeBySourceAsync(symbol, ctx.startCompact, ctx.endCompact, "sina", { timeout: 20000, priceSemantics: ctx.priceSemantics.effective });
  }
  if (sourceName === "baostock") {
    return fetchBaostockAsync(symbol, ctx.days, { priceSemantics: ctx.priceSemantics.effective });
  }
  return { ok: false, error: `unsupported daily source in priority: ${sourceName}` };
}

function mergeShareVolumeByDate(bars, volByDate, volumeSource) {
  if (!volByDate || !volByDate.size) return { bars, merged: 0 };
  let merged = 0;
  const out = bars.map((b) => {
    const v = volByDate.get(b.date);
    if (!(v > 0)) return b;
    merged += 1;
    return {
      ...b,
      volume: Math.round(v),
      volume_usable: true,
      liquidity_usable: true,
      volume_source: volumeSource,
      volume_confidence: "reported",
      liquidity_source: "share_volume"
    };
  });
  return { bars: out, merged };
}

function shouldEnrichShareVolumeFromEastmoney(options = {}) {
  return false;
}

function shouldEnrichShareVolume(options = {}) {
  if (options.enrichShareVolume === false) return false;
  if (options.source === "eastmoney") return false;
  return true;
}

function enrichBarsShareVolume(symbol, bars, ctx) {
  const { shareVolumeUsableRatio } = require("./bar_liquidity");
  if (!Array.isArray(bars) || !bars.length) return { bars, enriched: false };
  if (shareVolumeUsableRatio(bars) >= 0.99) {
    return { bars, enriched: false, reason: "share_volume_already_usable" };
  }
  const attempts = [];

  try {
    const sina = fetchAkshareRangeBySource(symbol, ctx.startCompact, ctx.endCompact, "sina", { timeout: 20000 });
    if (sina.ok && Array.isArray(sina.rows) && sina.rows.length) {
      const sinaBars = normalizeRowsAll(sina.rows, symbol);
      const volByDate = new Map();
      for (const b of sinaBars) {
        if (b.volume > 0) volByDate.set(b.date, b.volume);
      }
      const { bars: mergedBars, merged } = mergeShareVolumeByDate(
        bars,
        volByDate,
        "sina_volume_merged"
      );
      attempts.push({ source: "akshare_sina", ok: merged > 0, merged_rows: merged });
      if (merged > 0) {
        return {
          bars: mergedBars,
          enriched: true,
          merged_rows: merged,
          source: "sina_volume_merged",
          attempts
        };
      }
    } else {
      attempts.push({ source: "akshare_sina", ok: false, error: sina.error || "sina_volume_fetch_failed" });
    }
  } catch (e) {
    attempts.push({ source: "akshare_sina", ok: false, error: e.message || String(e) });
  }

  try {
    const tx = fetchAkshareRangeBySource(symbol, ctx.startCompact, ctx.endCompact, "tencent", { timeout: 20000 });
    if (tx.ok && Array.isArray(tx.rows) && tx.rows.length) {
      const txBars = normalizeRowsAll(tx.rows, symbol);
      const volByDate = new Map();
      for (const b of txBars) {
        if (b.volume > 0) volByDate.set(b.date, b.volume);
      }
      const { bars: mergedBars, merged } = mergeShareVolumeByDate(
        bars,
        volByDate,
        "tencent_volume_merged"
      );
      attempts.push({ source: "akshare_tencent", ok: merged > 0, merged_rows: merged });
      if (merged > 0) {
        return {
          bars: mergedBars,
          enriched: true,
          merged_rows: merged,
          source: "tencent_volume_merged",
          attempts
        };
      }
    } else {
      attempts.push({ source: "akshare_tencent", ok: false, error: tx.error || "tencent_volume_fetch_failed" });
    }
  } catch (e) {
    attempts.push({ source: "akshare_tencent", ok: false, error: e.message || String(e) });
  }

  try {
    const bao = fetchBaostockRange(symbol, ctx.startIso, ctx.endIso, { priceSemantics: "raw" });
    if (bao.ok && Array.isArray(bao.rows) && bao.rows.length) {
      const baoBars = normalizeRowsAll(bao.rows, symbol);
      const volByDate = new Map();
      for (const b of baoBars) {
        if (b.volume > 0) volByDate.set(b.date, b.volume);
      }
      const { bars: mergedBars, merged } = mergeShareVolumeByDate(
        bars,
        volByDate,
        "baostock_volume_merged"
      );
      attempts.push({ source: "baostock", ok: merged > 0, merged_rows: merged });
      if (merged > 0) {
        return {
          bars: mergedBars,
          enriched: true,
          merged_rows: merged,
          source: "baostock_volume_merged",
          attempts
        };
      }
    } else {
      attempts.push({ source: "baostock", ok: false, error: bao.error || "baostock_volume_fetch_failed" });
    }
  } catch (e) {
    attempts.push({ source: "baostock", ok: false, error: e.message || String(e) });
  }

  return {
    bars,
    enriched: false,
    error: attempts.map((a) => a.error).filter(Boolean).pop() || "volume_enrichment_failed",
    attempts
  };
}

/** @deprecated Eastmoney volume merge disabled; use enrichBarsShareVolume */
function enrichBarsShareVolumeFromEastmoney(symbol, bars, ctx) {
  return enrichBarsShareVolume(symbol, bars, ctx);
}

function finalizeShareVolumeForBars(bars, enrichmentMeta) {
  const { inferShareVolumeFromAmountBars } = require("./bar_liquidity");
  const arCfg = config.alpha_research || {};
  if (enrichmentMeta?.enriched && enrichmentMeta.source !== "amount_turnover_inferred") {
    return { bars, meta: enrichmentMeta };
  }
  if (arCfg.infer_share_volume_from_amount === false) {
    return { bars, meta: enrichmentMeta || { enriched: false, reason: "amount_inference_disabled" } };
  }
  const inferred = inferShareVolumeFromAmountBars(bars, { enabled: arCfg.infer_share_volume_from_amount !== false });
  if (inferred.inferred_rows > 0) {
    return {
      bars: inferred.bars,
      meta: {
        enriched: true,
        merged_rows: inferred.inferred_rows,
        source: "amount_turnover_inferred",
        inference_confidence: "low",
        attempts: enrichmentMeta?.attempts || [],
        fallback: "amount_over_close"
      }
    };
  }
  return { bars, meta: enrichmentMeta || { enriched: false } };
}

function dailyBarCacheEnabled(options = {}) {
  if (options.dailyBarCache === false || options.useDailyBarCache === false) return false;
  if (process.env.ASHARE_DAILY_BAR_CACHE === "0") return false;
  if (config.daily_bar_cache && config.daily_bar_cache.enabled === false) return false;
  return true;
}

function dailyBarCacheFileOptions(options = {}) {
  const dir = options.dailyBarCacheDir || process.env.ASHARE_DAILY_BAR_CACHE_DIR || "";
  return dir ? { cacheRoot: dir } : {};
}

function dailyBarCacheMaxBars() {
  const configured = Number(config.daily_bar_cache && config.daily_bar_cache.max_bars);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 1500;
}

function lookupDailyBarCache(symbol, options, ctx) {
  if (!dailyBarCacheEnabled(options) || providerMode() === "mock") return null;
  const semantics = ctx.priceSemantics?.effective || "raw";
  const sources = getSourcePriority("daily", options).filter((source) => source && source !== "mock");
  for (const sourceName of sources) {
    let record = null;
    try {
      record = dailyBarCache.read({
        ...dailyBarCacheFileOptions(options),
        symbol,
        source: sourceName,
        priceSemantics: semantics
      });
    } catch {
      continue;
    }
    if (!record) continue;
    const decision = dailyBarCache.coverageDecision(record.bars, {
      cacheMode: ctx.cacheMode || "tail",
      startIso: ctx.startIso,
      endIso: ctx.endIso,
      days: ctx.days,
      expectedMinRows: ctx.expectedMinRows,
      now: options.now
    });
    if (!decision.hit) continue;
    let bars = decision.bars || record.bars;
    if ((ctx.cacheMode || "tail") !== "range") {
      const days = Number(ctx.days);
      if (Number.isFinite(days) && days > 0) bars = bars.slice(-days);
    }
    const quality = evaluateBarQuality(bars, { expectedMinRows: ctx.expectedMinRows });
    if (!quality.acceptable) continue;
    return {
      source: sourceName,
      bars,
      errors: [],
      quality,
      is_mock: false,
      price_semantics: ctx.priceSemantics || resolvePriceSemantics({ priceSemantics: semantics }),
      fallback_attempts: [{
        source: sourceName,
        ok: true,
        cache_hit: true,
        latest_bar_date: decision.latest_bar_date
      }],
      selected_source_reason: "daily_bar_cache",
      amount_vs_volume_warning: buildAmountVsVolumeWarning(bars, sourceName),
      volume_enrichment: null,
      daily_bar_cache: {
        schema: dailyBarCache.SCHEMA,
        hit: true,
        stored: false,
        source: sourceName,
        latest_bar_date: decision.latest_bar_date,
        bar_count: bars.length,
        reason: decision.reason
      }
    };
  }
  return null;
}

function storeDailyBarCache(symbol, options, ctx, result) {
  if (!result || result.daily_bar_cache?.hit) return result;
  if (!dailyBarCacheEnabled(options)) return result;
  if (result.is_mock || result.source === "mock" || result.source === "none") return result;
  if (!result.quality?.acceptable || !Array.isArray(result.bars) || !result.bars.length) return result;
  try {
    const stored = dailyBarCache.writeMerged({
      ...dailyBarCacheFileOptions(options),
      symbol,
      source: result.source,
      priceSemantics: result.price_semantics?.effective || ctx.priceSemantics?.effective || "raw",
      bars: result.bars,
      maxBars: dailyBarCacheMaxBars()
    });
    return {
      ...result,
      daily_bar_cache: {
        schema: dailyBarCache.SCHEMA,
        hit: false,
        stored: true,
        source: result.source,
        latest_bar_date: stored.latest_bar_date,
        bar_count: stored.bar_count
      }
    };
  } catch (error) {
    return {
      ...result,
      daily_bar_cache: {
        schema: dailyBarCache.SCHEMA,
        hit: false,
        stored: false,
        error: error.message
      }
    };
  }
}

function enrichCachedDailyIfNeeded(symbol, options, ctx, cached) {
  const sourceName = cached.source;
  if (
    (sourceName !== "akshare_tencent" && sourceName !== "akshare_sina") ||
    !shouldEnrichShareVolume(options) ||
    require("./bar_liquidity").shareVolumeUsableRatio(cached.bars) >= 0.5
  ) {
    return cached;
  }
  let volumeEnrichment = enrichBarsShareVolume(symbol, cached.bars, ctx);
  let finalBars = volumeEnrichment.enriched ? volumeEnrichment.bars : cached.bars;
  const finalized = finalizeShareVolumeForBars(finalBars, volumeEnrichment);
  finalBars = finalized.bars;
  volumeEnrichment = finalized.meta;
  const quality = evaluateBarQuality(finalBars, { expectedMinRows: ctx.expectedMinRows });
  const enriched = {
    ...cached,
    bars: finalBars,
    quality,
    amount_vs_volume_warning: buildAmountVsVolumeWarning(finalBars, sourceName),
    volume_enrichment: volumeEnrichment
      ? {
          enriched: volumeEnrichment.enriched,
          merged_rows: volumeEnrichment.merged_rows,
          source: volumeEnrichment.source,
          error: volumeEnrichment.error,
          attempts: volumeEnrichment.attempts
        }
      : null
  };
  if (!volumeEnrichment?.enriched || !quality.acceptable) return enriched;
  const stored = storeDailyBarCache(symbol, options, ctx, {
    ...enriched,
    daily_bar_cache: { ...enriched.daily_bar_cache, hit: false }
  });
  return {
    ...stored,
    daily_bar_cache: { ...stored.daily_bar_cache, hit: true, refreshed_volume: true }
  };
}

function attemptDailyProviders(symbol, options, ctx) {
  const mode = providerMode();
  const errors = [];
  const fallbackAttempts = [];
  const allowMock = resolveAllowMockFallback(options);
  const expectedMinRows = ctx.expectedMinRows;

  if (mode === "mock") {
    if (!allowMock) {
      return buildMockFallbackBlockedResult(errors, expectedMinRows, {
        fallback_attempts: fallbackAttempts,
        use_case: options.useCase || null
      });
    }
    const mockBars = ctx.getMockBars();
    return {
      source: "mock",
      bars: mockBars,
      errors,
      quality: evaluateBarQuality(mockBars, { expectedMinRows }),
      is_mock: true,
      price_semantics: ctx.priceSemantics || resolvePriceSemantics({ priceSemantics: "raw" }),
      fallback_attempts: fallbackAttempts,
      selected_source_reason: "data_mode_mock"
    };
  }

  const cached = lookupDailyBarCache(symbol, options, ctx);
  if (cached) return enrichCachedDailyIfNeeded(symbol, options, ctx, cached);

  const dailyPriority = getSourcePriority("daily", options);
  for (const sourceName of dailyPriority) {
    if (sourceName === "mock") continue;
    const attempt = { source: sourceName, ok: false };
    fallbackAttempts.push(attempt);
    try {
      const providerResult = ctx.fetchBySource(sourceName);
      if (!providerResult.ok) {
        const err = providerResult.error || `${sourceName} failed`;
        errors.push(err);
        attempt.error = err;
        continue;
      }
      if (providerResult.price_semantics && providerResult.price_semantics !== ctx.priceSemantics?.effective) {
        const err = `${sourceName} price semantics mismatch: requested ${ctx.priceSemantics?.effective}, received ${providerResult.price_semantics}`;
        errors.push(err);
        attempt.error = err;
        continue;
      }
      const bars = ctx.normalizeRowsFn(providerResult.rows);
      let finalBars = bars;
      let volumeEnrichment = null;
      if (
        (sourceName === "akshare_tencent" || sourceName === "akshare_sina") &&
        shouldEnrichShareVolume(options) &&
        require("./bar_liquidity").shareVolumeUsableRatio(finalBars) < 0.5
      ) {
        volumeEnrichment = enrichBarsShareVolume(symbol, finalBars, ctx);
        if (volumeEnrichment.enriched) finalBars = volumeEnrichment.bars;
      }
      const finalized = finalizeShareVolumeForBars(finalBars, volumeEnrichment);
      finalBars = finalized.bars;
      volumeEnrichment = finalized.meta;
      const quality = evaluateBarQuality(finalBars, { expectedMinRows });
      attempt.ok = true;
      attempt.quality_score = quality.score;
      if (quality.acceptable || mode === "real_only") {
        return storeDailyBarCache(symbol, options, ctx, {
          source: sourceName,
          bars: finalBars,
          errors,
          quality,
          is_mock: false,
          price_semantics: {
            ...(ctx.priceSemantics || resolvePriceSemantics({ priceSemantics: "raw" })),
            provider_reported: providerResult.price_semantics || null
          },
          fallback_attempts: fallbackAttempts,
          selected_source_reason: quality.acceptable ? "quality_acceptable" : "real_only_mode",
          amount_vs_volume_warning: buildAmountVsVolumeWarning(finalBars, sourceName),
          volume_enrichment: volumeEnrichment
            ? {
                enriched: volumeEnrichment.enriched,
                merged_rows: volumeEnrichment.merged_rows,
                source: volumeEnrichment.source,
                error: volumeEnrichment.error,
                attempts: volumeEnrichment.attempts
              }
            : null
        });
      }
      const qErr = `${sourceName} quality below threshold (${quality.score})`;
      errors.push(qErr);
      attempt.quality_rejected = true;
    } catch (e) {
      const err = `${sourceName} execution failed: ${e.message}`;
      errors.push(err);
      attempt.error = e.message;
    }
  }

  if (mode === "real_only") {
    throw new Error(`Real providers failed for ${symbol}: ${errors.join(" | ")}`);
  }

  if (!allowMock) {
    return buildMockFallbackBlockedResult(errors, expectedMinRows, {
      fallback_attempts: fallbackAttempts,
      use_case: options.useCase || null
    });
  }

  const mockBars = ctx.getMockBars();
  return {
    source: "mock",
    bars: mockBars,
    errors,
    quality: evaluateBarQuality(mockBars, { expectedMinRows }),
    is_mock: true,
    price_semantics: ctx.priceSemantics || resolvePriceSemantics({ priceSemantics: "raw" }),
    fallback_attempts: fallbackAttempts,
    selected_source_reason: "mock_fallback_after_real_failure",
    mock_fallback_allowed: true
  };
}

function resolveSymbolBarsForRange(symbol, startDate, endDate, options = {}) {
  const priceSemantics = resolvePriceSemantics(options);
  const warmupStart = addCalendarDays(startDate, -200);
  const startCompact = toCompactYmd(warmupStart);
  const endCompact = toCompactYmd(endDate);
  const startIso = `${startCompact.slice(0, 4)}-${startCompact.slice(4, 6)}-${startCompact.slice(6, 8)}`;
  const endIso = `${endCompact.slice(0, 4)}-${endCompact.slice(4, 6)}-${endCompact.slice(6, 8)}`;
  const d0 = warmupStart.slice(0, 10);
  const d1 = endDate.slice(0, 10);
  const expectedMinRows = Math.max(60, dayDiff(d0, d1) * 0.45);
  const span = Math.ceil(
    (new Date(`${endDate.slice(0, 10)}T12:00:00`) - new Date(`${warmupStart.slice(0, 10)}T12:00:00`)) /
      (86400 * 1000)
  );
  const fetchCtx = { startCompact, endCompact, startIso, endIso, days: span, priceSemantics };

  return attemptDailyProviders(symbol, options, {
    ...fetchCtx,
    cacheMode: "range",
    expectedMinRows,
    normalizeRowsFn: (rows) => normalizeRowsAll(rows, symbol).filter((b) => b.date >= d0 && b.date <= d1),
    fetchBySource: (sourceName) => fetchDailyBySourceName(symbol, sourceName, fetchCtx),
    getMockBars: () => {
      const mockDays = Math.min(2000, Math.max(400, span + 50));
      return getSymbolData(symbol, mockDays).filter((b) => b.date >= d0 && b.date <= d1);
    }
  });
}

function akshareSource() {
  const source = String(config.akshare_source || "sina").toLowerCase();
  if (source === "eastmoney") return "eastmoney";
  if (source === "tencent") return "tencent";
  return "sina";
}

function fetchAkshare(symbol, days = 80) {
  const plainCode = toPlainCode(symbol);
  const tencentCode = toTencentCode(symbol);
  const source = akshareSource();
  const { start, end } = dateRange(days);
  const script = `
import json, sys
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare import failed: {e}"}))
    raise SystemExit(0)
source = sys.argv[1]
symbol = sys.argv[2]
tx_symbol = sys.argv[3]
start_date = sys.argv[4]
end_date = sys.argv[5]
try:
    if source == "eastmoney":
        df = ak.stock_zh_a_hist(symbol=symbol, period="daily", start_date=start_date, end_date=end_date, adjust="")
    else:
        df = ak.stock_zh_a_hist_tx(symbol=tx_symbol, start_date=start_date, end_date=end_date, adjust="")
    if df is None or df.empty:
        print(json.dumps({"ok": False, "error": "akshare returned empty dataframe"}))
        raise SystemExit(0)
    rows = []
    if source == "eastmoney":
        for _, row in df.iterrows():
            amt = float(row["成交额"]) if "成交额" in df.columns else None
            rows.append({
                "date": str(row["日期"])[:10],
                "open": float(row["开盘"]),
                "high": float(row["最高"]),
                "low": float(row["最低"]),
                "close": float(row["收盘"]),
                "volume": float(row["成交量"]),
                "amount": amt,
                "volume_source": "eastmoney_volume",
                "amount_source": "eastmoney_amount" if amt is not None else "missing"
            })
    else:
        for _, row in df.iterrows():
            vol = None
            if "volume" in df.columns:
                try:
                    vol = float(row["volume"])
                except Exception:
                    vol = None
            amt = float(row["amount"]) if "amount" in df.columns else None
            rows.append({
                "date": str(row["date"])[:10],
                "open": float(row["open"]),
                "high": float(row["high"]),
                "low": float(row["low"]),
                "close": float(row["close"]),
                "volume": vol,
                "amount": amt,
                "volume_source": "tencent_volume" if vol is not None else "missing",
                "amount_source": "tencent_amount" if amt is not None else "missing"
            })
    print(json.dumps({"ok": True, "rows": rows}))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare({source}) query failed: {e}"}))
`;
  return runPython(script, [source, plainCode, tencentCode, start, end]);
}

function fetchAkshareSinaHourly(symbol) {
  const sinaCode = toSinaCode(symbol);
  const script = `
import json, sys
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare import failed: {e}"}))
    raise SystemExit(0)
sina_symbol = sys.argv[1]
try:
    df = ak.stock_zh_a_minute(symbol=sina_symbol, period="60", adjust="")
    if df is None or df.empty:
        print(json.dumps({"ok": False, "error": "akshare sina 60m returned empty dataframe"}))
        raise SystemExit(0)
    rows = []
    for _, row in df.iterrows():
        dt = str(row.get("day", row.get("datetime", "")))[:19]
        rows.append({
            "datetime": dt,
            "open": float(row.get("open", 0)),
            "high": float(row.get("high", 0)),
            "low": float(row.get("low", 0)),
            "close": float(row.get("close", 0)),
            "volume": float(row.get("volume", 0))
        })
    print(json.dumps({"ok": True, "rows": rows, "source": "akshare_sina_60m"}, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare sina 60m query failed: {e}"}, ensure_ascii=False))
`;
  return runPython(script, [sinaCode], { timeout: 50000 });
}

function fetchAkshareHourly(symbol) {
  const plainCode = toPlainCode(symbol);
  const script = `
import json, sys
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare import failed: {e}"}))
    raise SystemExit(0)
symbol = sys.argv[1]
try:
    df = ak.stock_zh_a_hist_min_em(symbol=symbol, period="60", adjust="")
    if df is None or df.empty:
        print(json.dumps({"ok": False, "error": "akshare 60m returned empty dataframe"}))
        raise SystemExit(0)
    rows = []
    for _, row in df.iterrows():
        rows.append({
            "datetime": str(row.get("时间", row.get("日期", row.get("datetime", ""))))[:19],
            "open": float(row.get("开盘", row.get("open", 0))),
            "high": float(row.get("最高", row.get("high", 0))),
            "low": float(row.get("最低", row.get("low", 0))),
            "close": float(row.get("收盘", row.get("close", 0))),
            "volume": float(row.get("成交量", row.get("volume", 0)))
        })
    print(json.dumps({"ok": True, "rows": rows}, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare 60m query failed: {e}"}, ensure_ascii=False))
`;
  return runPython(script, [plainCode], { timeout: 50000 });
}

function buildMockHourlyBars(symbol, bars = 80) {
  const dailyBars = getSymbolData(symbol, Math.max(25, Math.ceil(bars / 4) + 5));
  const rows = [];
  for (const day of dailyBars) {
    const anchors = ["10:30:00", "11:30:00", "14:00:00", "15:00:00"];
    let prev = day.open;
    for (let i = 0; i < anchors.length; i += 1) {
      const progress = (i + 1) / anchors.length;
      const close = Number((day.open + (day.close - day.open) * progress).toFixed(2));
      const open = Number(prev.toFixed(2));
      const high = Number((Math.max(open, close) * 1.002).toFixed(2));
      const low = Number((Math.min(open, close) * 0.998).toFixed(2));
      rows.push({
        datetime: `${day.date} ${anchors[i]}`,
        symbol,
        open,
        high,
        low,
        close,
        volume: Math.round(day.volume / anchors.length)
      });
      prev = close;
    }
  }
  return rows.slice(-bars);
}

function fetchBaostock(symbol, days = 80) {
  const baoCode = toBaoCode(symbol);
  const { start, end } = dateRange(days);
  const startIso = `${start.slice(0, 4)}-${start.slice(4, 6)}-${start.slice(6, 8)}`;
  const endIso = `${end.slice(0, 4)}-${end.slice(4, 6)}-${end.slice(6, 8)}`;
  const script = `
import json, sys
try:
    import baostock as bs
except Exception as e:
    print(json.dumps({"ok": False, "error": f"baostock import failed: {e}"}))
    raise SystemExit(0)
code = sys.argv[1]
start_date = sys.argv[2]
end_date = sys.argv[3]
lg = bs.login()
if lg is None:
    print(json.dumps({"ok": False, "error": "baostock login returned None (network or service unavailable)"}))
    raise SystemExit(0)
if lg.error_code != "0":
    print(json.dumps({"ok": False, "error": f"baostock login failed: {lg.error_msg}"}))
    raise SystemExit(0)
try:
    rs = bs.query_history_k_data_plus(
        code,
        "date,open,high,low,close,volume",
        start_date=start_date,
        end_date=end_date,
        frequency="d",
        adjustflag="3"
    )
    if rs is None:
        print(json.dumps({"ok": False, "error": "baostock query returned None"}))
        raise SystemExit(0)
    rows = []
    while (rs.error_code == "0") and rs.next():
        d = rs.get_row_data()
        rows.append({
            "date": d[0],
            "open": float(d[1]),
            "high": float(d[2]),
            "low": float(d[3]),
            "close": float(d[4]),
            "volume": float(d[5]) if d[5] not in ("", None) else 0.0
        })
    if not rows:
        print(json.dumps({"ok": False, "error": "baostock returned empty rows"}))
    else:
        print(json.dumps({"ok": True, "rows": rows}))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"baostock query failed: {e}"}))
finally:
    bs.logout()
`;
  return runPython(script, [baoCode, startIso, endIso], { preferLocalVenv: true, timeout: 8000 });
}

async function fetchBaostockAsync(symbol, days = 80, options = {}) {
  const baoCode = toBaoCode(symbol);
  const { start, end } = dateRange(days);
  const startIso = `${start.slice(0, 4)}-${start.slice(4, 6)}-${start.slice(6, 8)}`;
  const endIso = `${end.slice(0, 4)}-${end.slice(4, 6)}-${end.slice(6, 8)}`;
  const script = `
import json, sys
try:
    import baostock as bs
except Exception as e:
    print(json.dumps({"ok": False, "error": f"baostock import failed: {e}"}))
    raise SystemExit(0)
code = sys.argv[1]
start_date = sys.argv[2]
end_date = sys.argv[3]
adjust_flag = sys.argv[4]
lg = bs.login()
if lg is None:
    print(json.dumps({"ok": False, "error": "baostock login returned None (network or service unavailable)"}))
    raise SystemExit(0)
if lg.error_code != "0":
    print(json.dumps({"ok": False, "error": f"baostock login failed: {lg.error_msg}"}))
    raise SystemExit(0)
try:
    rs = bs.query_history_k_data_plus(
        code,
        "date,open,high,low,close,volume",
        start_date=start_date,
        end_date=end_date,
        frequency="d",
        adjustflag=adjust_flag
    )
    if rs is None:
        print(json.dumps({"ok": False, "error": "baostock query returned None"}))
        raise SystemExit(0)
    rows = []
    while (rs.error_code == "0") and rs.next():
        d = rs.get_row_data()
        rows.append({
            "date": d[0],
            "open": float(d[1]),
            "high": float(d[2]),
            "low": float(d[3]),
            "close": float(d[4]),
            "volume": float(d[5]) if d[5] not in ("", None) else 0.0
        })
    if not rows:
        print(json.dumps({"ok": False, "error": "baostock returned empty rows"}))
    else:
        print(json.dumps({"ok": True, "rows": rows, "price_semantics": "adjusted" if adjust_flag == "2" else "raw", "adjustflag": adjust_flag}))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"baostock query failed: {e}"}))
finally:
    bs.logout()
`;
  const semantics = resolvePriceSemantics(options);
  return runPythonAsync(script, [baoCode, startIso, endIso, baostockAdjustFlag(semantics)], { preferLocalVenv: true, timeout: 8000 });
}

function providerMode() {
  return String(config.data_mode || "real_preferred").toLowerCase();
}

function resolveSymbolData(symbol, days = 80, options = {}) {
  const priceSemantics = resolvePriceSemantics(options);
  const expectedMinRows = Math.max(20, Math.floor(days * 0.55));
  const range = dateRange(days);
  const startIso = `${range.start.slice(0, 4)}-${range.start.slice(4, 6)}-${range.start.slice(6, 8)}`;
  const endIso = `${range.end.slice(0, 4)}-${range.end.slice(4, 6)}-${range.end.slice(6, 8)}`;
  const fetchCtx = {
    startCompact: range.start,
    endCompact: range.end,
    startIso,
    endIso,
    days,
    priceSemantics
  };

  return attemptDailyProviders(symbol, options, {
    ...fetchCtx,
    cacheMode: "tail",
    expectedMinRows,
    normalizeRowsFn: (rows) => normalizeRows(rows, symbol, days),
    fetchBySource: (sourceName) => {
      return fetchDailyBySourceName(symbol, sourceName, fetchCtx);
    },
    getMockBars: () => getSymbolData(symbol, days)
  });
}

async function resolveSymbolDataAsync(symbol, days = 80, options = {}) {
  const priceSemantics = resolvePriceSemantics(options);
  const mode = providerMode();
  const errors = [];
  const fallbackAttempts = [];
  const allowMock = resolveAllowMockFallback(options);
  const expectedMinRows = Math.max(20, Math.floor(days * 0.55));
  const range = dateRange(days);
  const startIso = `${range.start.slice(0, 4)}-${range.start.slice(4, 6)}-${range.start.slice(6, 8)}`;
  const endIso = `${range.end.slice(0, 4)}-${range.end.slice(4, 6)}-${range.end.slice(6, 8)}`;
  const fetchCtx = {
    startCompact: range.start,
    endCompact: range.end,
    startIso,
    endIso,
    days,
    priceSemantics,
    cacheMode: "tail",
    expectedMinRows
  };

  if (mode === "mock") {
    if (!allowMock) {
      return buildMockFallbackBlockedResult(errors, expectedMinRows, {
        fallback_attempts: fallbackAttempts,
        use_case: options.useCase || null
      });
    }
    const mockBars = getSymbolData(symbol, days);
    return {
      source: "mock",
      bars: mockBars,
      errors,
      quality: evaluateBarQuality(mockBars, { expectedMinRows }),
      is_mock: true,
      price_semantics: priceSemantics,
      fallback_attempts: fallbackAttempts,
      selected_source_reason: "data_mode_mock"
    };
  }

  const cached = lookupDailyBarCache(symbol, options, fetchCtx);
  if (cached) return cached;

  const dailyPriority = getSourcePriority("daily", options);
  for (const sourceName of dailyPriority) {
    if (sourceName === "mock") continue;
    const attempt = { source: sourceName, ok: false };
    fallbackAttempts.push(attempt);
    try {
      const providerResult = await fetchDailyBySourceNameAsync(symbol, sourceName, fetchCtx);
      if (!providerResult.ok) {
        const err = providerResult.error || `${sourceName} failed`;
        errors.push(err);
        attempt.error = err;
        continue;
      }
      if (providerResult.price_semantics && providerResult.price_semantics !== priceSemantics.effective) {
        const err = `${sourceName} price semantics mismatch: requested ${priceSemantics.effective}, received ${providerResult.price_semantics}`;
        errors.push(err);
        attempt.error = err;
        continue;
      }
      const bars = normalizeRows(providerResult.rows, symbol, days);
      const quality = evaluateBarQuality(bars, { expectedMinRows });
      attempt.ok = true;
      attempt.quality_score = quality.score;
      if (quality.acceptable || mode === "real_only") {
        return storeDailyBarCache(symbol, options, fetchCtx, {
          source: sourceName,
          bars,
          errors,
          quality,
          is_mock: false,
          price_semantics: { ...priceSemantics, provider_reported: providerResult.price_semantics || null },
          fallback_attempts: fallbackAttempts,
          selected_source_reason: quality.acceptable ? "quality_acceptable" : "real_only_mode",
          amount_vs_volume_warning: buildAmountVsVolumeWarning(bars, sourceName)
        });
      }
      errors.push(`${sourceName} quality below threshold (${quality.score})`);
      attempt.quality_rejected = true;
    } catch (e) {
      errors.push(`${sourceName} execution failed: ${e.message}`);
      attempt.error = e.message;
    }
  }

  if (mode === "real_only") {
    throw new Error(`Real providers failed for ${symbol}: ${errors.join(" | ")}`);
  }

  if (!allowMock) {
    return buildMockFallbackBlockedResult(errors, expectedMinRows, {
      fallback_attempts: fallbackAttempts,
      use_case: options.useCase || null
    });
  }

  const mockBars = getSymbolData(symbol, days);
  return {
    source: "mock",
    bars: mockBars,
    errors,
    quality: evaluateBarQuality(mockBars, { expectedMinRows }),
    is_mock: true,
    price_semantics: priceSemantics,
    fallback_attempts: fallbackAttempts,
    selected_source_reason: "mock_fallback_after_real_failure"
  };
}

function resolveSymbolHourlyData(symbol, bars = 80, options = {}) {
  const mode = providerMode();
  const errors = [];
  const fallbackAttempts = [];
  const allowMock = resolveAllowMockFallback(options);
  const expectedMinRows = Math.max(24, Math.floor(bars * 0.55));

  if (mode === "mock") {
    if (!allowMock) {
      return {
        ...buildMockFallbackBlockedResult(errors, expectedMinRows, {
          fallback_attempts: fallbackAttempts,
          use_case: options.useCase || null
        }),
        source: "none"
      };
    }
    const mockBars = buildMockHourlyBars(symbol, bars);
    return {
      source: "mock_hourly",
      bars: mockBars,
      errors,
      quality: evaluateIntradayQuality(mockBars, { expectedMinRows }),
      is_mock: true,
      fallback_attempts: fallbackAttempts,
      selected_source_reason: "data_mode_mock"
    };
  }

  const hourlyPriority = getSourcePriority("hourly", options);
  for (const sourceName of hourlyPriority) {
    if (sourceName === "mock_hourly") continue;
    const attempt = { source: sourceName, ok: false };
    fallbackAttempts.push(attempt);
    try {
      let hourly;
      if (sourceName === "akshare_sina_60m") {
        hourly = fetchAkshareSinaHourly(symbol);
        recordReceivedSource("akshare_sina_60m");
      } else if (sourceName === "akshare_eastmoney_60m") {
        hourly = fetchAkshareHourly(symbol);
        recordReceivedSource("akshare_eastmoney_60m");
      } else {
        errors.push(`unsupported hourly source in priority: ${sourceName}`);
        attempt.error = "unsupported_source";
        continue;
      }
      if (!hourly.ok) {
        errors.push(hourly.error || `${sourceName} failed`);
        attempt.error = hourly.error || `${sourceName} failed`;
        continue;
      }
      const normalized = normalizeIntradayRows(hourly.rows, symbol).slice(-bars);
      const quality = evaluateIntradayQuality(normalized, { expectedMinRows });
      attempt.ok = true;
      attempt.quality_score = quality.score;
      return {
        source: sourceName,
        bars: normalized,
        errors,
        quality,
        is_mock: false,
        fallback_attempts: fallbackAttempts,
        selected_source_reason: "hourly_provider_ok"
      };
    } catch (e) {
      errors.push(`${sourceName} execution failed: ${e.message}`);
      attempt.error = e.message;
    }
  }

  if (mode === "real_only") {
    throw new Error(`Real hourly provider failed for ${symbol}: ${errors.join(" | ")}`);
  }

  if (!allowMock) {
    return {
      ...buildMockFallbackBlockedResult(errors, expectedMinRows, {
        fallback_attempts: fallbackAttempts,
        use_case: options.useCase || null
      }),
      source: "none"
    };
  }

  const mockBars = buildMockHourlyBars(symbol, bars);
  return {
    source: "mock_hourly",
    bars: mockBars,
    errors,
    quality: evaluateIntradayQuality(mockBars, { expectedMinRows }),
    is_mock: true,
    fallback_attempts: fallbackAttempts,
    selected_source_reason: "mock_hourly_fallback_after_real_failure"
  };
}

function getLatestBarWithSource(symbol) {
  const resolved = resolveSymbolData(symbol, 80, { useCase: "data" });
  return {
    source: resolved.source,
    bar: resolved.bars[resolved.bars.length - 1],
    bars: resolved.bars || [],
    errors: resolved.errors || [],
    quality: resolved.quality || null
  };
}

function getMarketData(symbols, days = 80) {
  const rows = [];
  const sources = {};
  const quality_by_symbol = {};
  for (const symbol of symbols) {
    const resolved = resolveSymbolData(symbol, days, { useCase: "data" });
    sources[symbol] = resolved.source;
    quality_by_symbol[symbol] = resolved.quality || null;
    rows.push(...resolved.bars);
  }
  return { rows, sources, quality_by_symbol };
}

function getFallbackMockLatestBar(symbol) {
  return { source: "mock", bar: getLatestBar(symbol), errors: [] };
}

function getFallbackMockMarketData(symbols, days = 80) {
  return { rows: getMockData(symbols, days), sources: Object.fromEntries(symbols.map((s) => [s, "mock"])) };
}

function getDataProviderHealth(symbol = "600519.SH", days = 30, options = {}) {
  const mode = providerMode();
  const akSource = akshareSource();
  const useCase = String(options.useCase || "").trim() || null;
  const dailyPriority = getSourcePriority("daily", options);
  const hourlyPriority = getSourcePriority("hourly", options);
  const allowMock = resolveAllowMockFallback(options);
  const health = {
    mode,
    akshare_source: akSource,
    symbol,
    days,
    use_case: useCase,
    source_priority_used: {
      daily: dailyPriority,
      hourly: hourlyPriority
    },
    provider_field_schema: PROVIDER_FIELD_SCHEMA,
    mock_fallback_blocked: !allowMock,
    fallback_attempts: [],
    selected_source_reason: null,
    amount_vs_volume_warning: null,
    is_mock: false,
    providers: {
      tushare: { ok: false, error: null, rows: 0, quality: null },
      akshare_tencent: { ok: false, error: null, rows: 0, quality: null },
      akshare_eastmoney: { ok: false, error: null, rows: 0, quality: null },
      baostock: { ok: false, error: null, rows: 0, quality: null },
      akshare_sina: { ok: false, error: null, rows: 0, quality: null },
      akshare_eastmoney_60m: { ok: false, error: null, rows: 0, quality: null },
      mock: { ok: true, error: null, rows: 0, quality: null }
    },
    effective_source: "mock",
    quality_gate: {
      min_accept_score: DATA_QUALITY_MIN_ACCEPT_SCORE
    },
    disclaimer: "BACKTEST / RESEARCH ONLY"
  };

  try {
    const range = dateRange(days);
    const semantics = resolvePriceSemantics({ useCase: useCase || "data" });
    const tushare = tushareProvider.fetchDailyRange(symbol, range.start, range.end, {
      priceSemantics: semantics.effective
    });
    health.providers.tushare.ok = !!tushare.ok;
    health.providers.tushare.error = tushare.ok ? null : tushare.error || "tushare failed";
    health.providers.tushare.rows = Array.isArray(tushare.rows) ? tushare.rows.length : 0;
    health.fallback_attempts.push({
      source: "tushare",
      ok: !!tushare.ok,
      error: tushare.ok ? null : tushare.error || "tushare failed"
    });
    if (tushare.ok) {
      const normalized = normalizeRows(tushare.rows, symbol, days);
      const q = evaluateBarQuality(normalized, {
        expectedMinRows: Math.max(20, Math.floor(days * 0.55))
      });
      health.providers.tushare.quality = q;
      health.fallback_attempts[health.fallback_attempts.length - 1].quality_acceptable = q.acceptable;
      if (q.acceptable) {
        health.effective_source = "tushare";
        health.selected_source_reason = "quality_acceptable";
      }
    }
  } catch (e) {
    health.providers.tushare.error = `tushare execution failed: ${e.message}`;
    health.fallback_attempts.push({ source: "tushare", ok: false, error: e.message });
  }

  try {
    const akTx = fetchAkshareRangeBySource(symbol, dateRange(days).start, dateRange(days).end, "tencent");
    health.providers.akshare_tencent.ok = !!akTx.ok;
    health.providers.akshare_tencent.error = akTx.ok ? null : akTx.error || "akshare_tencent failed";
    health.providers.akshare_tencent.rows = Array.isArray(akTx.rows) ? akTx.rows.length : 0;
    health.fallback_attempts.push({
      source: "akshare_tencent",
      ok: !!akTx.ok,
      error: akTx.ok ? null : akTx.error || "akshare_tencent failed"
    });
    if (akTx.ok) {
      const normalized = normalizeRows(akTx.rows, symbol, days);
      const q = evaluateBarQuality(normalized, { expectedMinRows: Math.max(20, Math.floor(days * 0.55)) });
      health.providers.akshare_tencent.quality = q;
      health.fallback_attempts[health.fallback_attempts.length - 1].quality_acceptable = q.acceptable;
      health.amount_vs_volume_warning = buildAmountVsVolumeWarning(normalized, "akshare_tencent");
      if (!health.providers.tushare.quality?.acceptable && q.acceptable) {
        health.effective_source = "akshare_tencent";
        health.selected_source_reason = "quality_acceptable";
      }
    }
  } catch (e) {
    health.providers.akshare_tencent.error = `akshare_tencent execution failed: ${e.message}`;
    health.fallback_attempts.push({ source: "akshare_tencent", ok: false, error: e.message });
  }

  try {
    const akEm = fetchAkshareRangeBySource(symbol, dateRange(days).start, dateRange(days).end, "eastmoney");
    health.providers.akshare_eastmoney.ok = !!akEm.ok;
    health.providers.akshare_eastmoney.error = akEm.ok ? null : akEm.error || "akshare_eastmoney failed";
    health.providers.akshare_eastmoney.rows = Array.isArray(akEm.rows) ? akEm.rows.length : 0;
    health.fallback_attempts.push({
      source: "akshare_eastmoney",
      ok: !!akEm.ok,
      error: akEm.ok ? null : akEm.error || "akshare_eastmoney failed"
    });
    if (akEm.ok) {
      const q = evaluateBarQuality(normalizeRows(akEm.rows, symbol, days), { expectedMinRows: Math.max(20, Math.floor(days * 0.55)) });
      health.providers.akshare_eastmoney.quality = q;
      health.fallback_attempts[health.fallback_attempts.length - 1].quality_acceptable = q.acceptable;
      if (
        !health.providers.tushare.quality?.acceptable &&
        !health.providers.akshare_tencent.quality?.acceptable &&
        q.acceptable
      ) {
        health.effective_source = "akshare_eastmoney";
        health.selected_source_reason = "quality_acceptable";
      }
    }
  } catch (e) {
    health.providers.akshare_eastmoney.error = `akshare_eastmoney execution failed: ${e.message}`;
    health.fallback_attempts.push({ source: "akshare_eastmoney", ok: false, error: e.message });
  }

  try {
    const bao = fetchBaostock(symbol, days);
    health.providers.baostock.ok = !!bao.ok;
    health.providers.baostock.error = bao.ok ? null : bao.error || "baostock failed";
    health.providers.baostock.rows = Array.isArray(bao.rows) ? bao.rows.length : 0;
    health.fallback_attempts.push({
      source: "baostock",
      ok: !!bao.ok,
      error: bao.ok ? null : bao.error || "baostock failed"
    });
    if (bao.ok) {
      const q = evaluateBarQuality(normalizeRows(bao.rows, symbol, days), { expectedMinRows: Math.max(20, Math.floor(days * 0.55)) });
      health.providers.baostock.quality = q;
      health.fallback_attempts[health.fallback_attempts.length - 1].quality_acceptable = q.acceptable;
      if (
        !health.providers.tushare.quality?.acceptable &&
        !health.providers.akshare_tencent.quality?.acceptable &&
        !health.providers.akshare_eastmoney.quality?.acceptable &&
        q.acceptable
      ) {
        health.effective_source = "baostock";
        health.selected_source_reason = "quality_acceptable";
      }
    }
  } catch (e) {
    health.providers.baostock.error = `baostock execution failed: ${e.message}`;
    health.fallback_attempts.push({ source: "baostock", ok: false, error: e.message });
  }

  try {
    const range = dateRange(days);
    const akSina = fetchAkshareRangeBySource(symbol, range.start, range.end, "sina");
    health.providers.akshare_sina.ok = !!akSina.ok;
    health.providers.akshare_sina.error = akSina.ok ? null : akSina.error || "akshare_sina failed";
    health.providers.akshare_sina.rows = Array.isArray(akSina.rows) ? akSina.rows.length : 0;
    health.fallback_attempts.push({
      source: "akshare_sina",
      ok: !!akSina.ok,
      error: akSina.ok ? null : akSina.error || "akshare_sina failed"
    });
    if (akSina.ok) {
      const q = evaluateBarQuality(normalizeRows(akSina.rows, symbol, days), {
        expectedMinRows: Math.max(20, Math.floor(days * 0.55))
      });
      health.providers.akshare_sina.quality = q;
      health.fallback_attempts[health.fallback_attempts.length - 1].quality_acceptable = q.acceptable;
      if (
        !health.providers.tushare.quality?.acceptable &&
        !health.providers.akshare_tencent.quality?.acceptable &&
        !health.providers.akshare_eastmoney.quality?.acceptable &&
        !health.providers.baostock.quality?.acceptable &&
        q.acceptable
      ) {
        health.effective_source = "akshare_sina";
        health.selected_source_reason = "quality_acceptable";
      }
    }
  } catch (e) {
    health.providers.akshare_sina.error = `akshare_sina execution failed: ${e.message}`;
    health.fallback_attempts.push({ source: "akshare_sina", ok: false, error: e.message });
  }

  try {
    const hour = fetchAkshareHourly(symbol);
    health.providers.akshare_eastmoney_60m.ok = !!hour.ok;
    health.providers.akshare_eastmoney_60m.error = hour.ok ? null : hour.error || "akshare_eastmoney_60m failed";
    health.providers.akshare_eastmoney_60m.rows = Array.isArray(hour.rows) ? hour.rows.length : 0;
    if (hour.ok) {
      const normalized = normalizeIntradayRows(hour.rows, symbol).slice(-days);
      health.providers.akshare_eastmoney_60m.quality = evaluateIntradayQuality(normalized, {
        expectedMinRows: Math.max(20, Math.floor(days * 0.55))
      });
    }
  } catch (e) {
    health.providers.akshare_eastmoney_60m.error = `akshare_eastmoney_60m execution failed: ${e.message}`;
  }

  const mockBars = getSymbolData(symbol, days);
  health.providers.mock.rows = mockBars.length;
  health.providers.mock.quality = evaluateBarQuality(mockBars, { expectedMinRows: Math.max(20, Math.floor(days * 0.55)) });
  if (mode === "mock") {
    health.effective_source = allowMock ? "mock" : "none";
    health.is_mock = allowMock;
    health.selected_source_reason = allowMock ? "data_mode_mock" : "mock_fallback_blocked";
  }
  if (
    mode === "real_only" &&
    !health.providers.tushare.quality?.acceptable &&
    !health.providers.akshare_tencent.quality?.acceptable &&
    !health.providers.akshare_eastmoney.quality?.acceptable &&
    !health.providers.baostock.quality?.acceptable &&
    !health.providers.akshare_sina.quality?.acceptable
  ) {
    health.effective_source = "none";
    health.selected_source_reason = "real_only_all_providers_failed";
  }
  if (
    health.effective_source === "mock" &&
    mode !== "mock" &&
    !allowMock
  ) {
    health.effective_source = "none";
    health.selected_source_reason = "mock_fallback_blocked";
    health.mock_fallback_blocked = true;
  }

  return health;
}

module.exports = {
  providerMode,
  resolveAllowMockFallback,
  resolveSymbolData,
  resolveSymbolDataAsync,
  resolveSymbolHourlyData,
  resolveSymbolBarsForRange,
  addCalendarDays,
  calendarTodayYmd,
  resolveAlphaResearchWindow,
  evaluateBarQuality,
  evaluateIntradayQuality,
  normalizeRowsAll,
  enrichBarsShareVolume,
  enrichBarsShareVolumeFromEastmoney,
  buildAmountVsVolumeWarning,
  lookupDailyBarCache,
  storeDailyBarCache,
  getLatestBarWithSource,
  getMarketData,
  getFallbackMockLatestBar,
  getFallbackMockMarketData,
  getDataProviderHealth,
  getSourcePriority,
  mapCliSourceToProvider,
  get received_source() {
    return received_source;
  },
  resetReceivedSource
};
