/**
 * 盯盘 / quote：默认 AkShare 新浪 spot（stock_zh_a_spot）。不使用腾讯/东财 quote 链。日线级数据由 data_provider 负责（回测等），与 quote 分离。
 */
const { execFileSync, spawnSync } = require("child_process");
const { TextDecoder } = require("util");
const config = require("./config.json");
const { getPythonSubprocessEnv } = require("./python_subprocess_env");
const { pythonCommand } = require("./python_exec");

/** 东财全市场 snapshot 可能较慢；单票 push2 单独更短超时便于快速失败切换 */
const PYTHON_SPOT_EM_TIMEOUT_MS = 45000;
const PYTHON_INDIVIDUAL_EM_TIMEOUT_MS = 22000;
const PYTHON_MAX_BUFFER = 8 * 1024 * 1024;
const QUOTE_MAX_ATTEMPTS_EM = 2;
const QUOTE_MAX_ATTEMPTS_INDIVIDUAL = 3;
const QUOTE_MAX_ATTEMPTS_TENCENT = 3;
const QUOTE_RETRY_BACKOFF_MS = 1500;
const TENCENT_QTIMG_CURL_TIMEOUT_MS = 13000;
/** 盯盘：单票新浪 hq.sinajs.cn（毫秒级）；全市场 akshare_spot 仅作慢速兜底。 */
const DEFAULT_QUOTE_PRIORITY = ["sina"];

function normalizeSymbol(symbol) {
  return String(symbol || "").toUpperCase().trim();
}

function toPlainCode(symbol) {
  return normalizeSymbol(symbol).split(".")[0];
}

/**
 * Accepts 600519.SH / 000001.SZ or bare 6-digit code; infers .SH/.SZ for Tencent qt / AkShare.
 * Heuristic: 60/68/69 → SH; 00/30 → SZ; leading 6 → SH; 0/3 → SZ.
 */
function ensureExchangeSymbol(symbol) {
  const s = normalizeSymbol(symbol);
  if (/^\d{6}\.(SH|SZ)$/.test(s)) return s;
  const digits = String(symbol || "")
    .toUpperCase()
    .replace(/[^0-9]/g, "")
    .slice(0, 6)
    .padStart(6, "0");
  if (!/^\d{6}$/.test(digits)) {
    throw new Error(`Invalid symbol "${symbol}"; use 000000.SH / 000000.SZ or a 6-digit code`);
  }
  const p2 = digits.slice(0, 2);
  if (p2 === "60" || p2 === "68" || p2 === "69") return `${digits}.SH`;
  if (p2 === "00" || p2 === "30") return `${digits}.SZ`;
  if (digits[0] === "6") return `${digits}.SH`;
  if (digits[0] === "0" || digits[0] === "3") return `${digits}.SZ`;
  return `${digits}.SZ`;
}

function sleepSync(ms) {
  const end = Date.now() + Math.max(0, ms);
  while (Date.now() < end) {
    // short busy wait; avoids adding async deps
  }
}

/** 000027.SZ -> sz000027；600519.SH -> sh600519（腾讯 qt 接口） */
function symbolToTencentMarketCode(symbolNormalized) {
  const norm = normalizeSymbol(symbolNormalized);
  const [rawNum, suf] = norm.split(".");
  const n6 = String(rawNum || "")
    .replace(/\D/g, "")
    .slice(0, 6)
    .padStart(6, "0");
  if (suf === "SZ") return `sz${n6}`;
  if (suf === "SH") return `sh${n6}`;
  throw new Error(`Tencent quote: unsupported market (need .SZ/.SH): ${symbolNormalized}`);
}

function curlGetBodySync(url, options = {}) {
  const args = ["-sS", "-L", "--connect-timeout", "8", "-m", "12", "-A", "Mozilla/5.0"];
  const headers = options.headers || {};
  for (const [key, value] of Object.entries(headers)) {
    if (value != null && String(value).trim()) {
      args.push("-H", `${key}: ${value}`);
    }
  }
  args.push(url);
  const res = spawnSync(
    "curl",
    args,
    {
      encoding: "buffer",
      maxBuffer: 256 * 1024,
      timeout: TENCENT_QTIMG_CURL_TIMEOUT_MS,
      env: getPythonSubprocessEnv()
    }
  );
  if (res.error) {
    if (res.error.code === "ENOENT") {
      throw new Error("curl not found in PATH (required for Tencent quote)");
    }
    throw res.error;
  }
  if (res.status !== 0) {
    const err = (res.stderr && res.stderr.toString()) || `curl exit ${res.status}`;
    throw new Error(err.trim() || `curl exit ${res.status}`);
  }
  const raw = res.stdout && Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(String(res.stdout || ""), "binary");
  try {
    return new TextDecoder("gbk").decode(raw);
  } catch {
    return raw.toString("latin1");
  }
}

/**
 * 腾讯实时行情：http://qt.gtimg.cn/q=sz000027
 * 返回形如 v_sz000027="1~名称~代码~最新~昨收~今开~..."，高/低/量/额在固定下标（0-based）。
 */
function parseTencentGtimgBody(raw, qLower) {
  const q = String(qLower || "").toLowerCase();
  if (!/^(sz|sh)\d{6}$/.test(q)) {
    return { ok: false, error: "Tencent quote: invalid qt code" };
  }
  const re = new RegExp(`v_${q}="([^"]*)"`, "i");
  const m = String(raw).match(re);
  if (!m) {
    return { ok: false, error: "Tencent quote: no v_=\"...\" line for symbol" };
  }
  const parts = m[1].split("~");
  const numAt = (i) => {
    const v = parts[i];
    if (v === undefined || v === "") return NaN;
    const x = parseFloat(String(v).replace(/,/g, ""));
    return Number.isFinite(x) ? x : NaN;
  };
  const last = numAt(3);
  if (!(last > 0)) {
    return { ok: false, error: "Tencent quote: invalid or missing last price" };
  }
  const prevClose = numAt(4);
  let open = numAt(5);
  let high = numAt(33);
  let low = numAt(34);
  const volume = numAt(36);
  let amount = numAt(37);
  const p35 = parts[35];
  if (p35 != null && String(p35).includes("/")) {
    const seg = String(p35).split("/").pop();
    const from35 = parseFloat(seg.replace(/,/g, ""));
    if (Number.isFinite(from35) && from35 > 0) {
      amount = from35;
    }
  }
  if (!(open > 0)) open = last;
  if (!(high > 0)) high = last;
  if (!(low > 0)) low = last;
  const name = String(parts[1] || "").trim();
  const code6 = String(parts[2] || q.slice(2))
    .replace(/\D/g, "")
    .slice(0, 6)
    .padStart(6, "0");
  return {
    ok: true,
    row: {
      code: code6,
      name,
      last,
      open,
      high,
      low,
      prev_close: Number.isFinite(prevClose) ? prevClose : 0,
      volume: Number.isFinite(volume) ? volume : 0,
      amount: Number.isFinite(amount) ? amount : 0,
      time: "",
      date: ""
    }
  };
}

function fetchTencentQuote(symbol) {
  try {
    const normalized = ensureExchangeSymbol(symbol);
    const q = symbolToTencentMarketCode(normalized);
    const url = `http://qt.gtimg.cn/q=${q}`;
    const body = curlGetBodySync(url);
    return parseTencentGtimgBody(body, q);
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

/**
 * 新浪单票实时：http://hq.sinajs.cn/list=sz300806
 * 字段：名称,今开,昨收,现价,最高,最低,…,成交量,成交额,…,日期,时间
 */
function parseSinaHqStrBody(raw, qLower) {
  const q = String(qLower || "").toLowerCase();
  if (!/^(sz|sh)\d{6}$/.test(q)) {
    return { ok: false, error: "Sina quote: invalid list code" };
  }
  const re = new RegExp(`hq_str_${q}="([^"]*)"`, "i");
  const m = String(raw).match(re);
  if (!m) {
    return { ok: false, error: "Sina quote: no hq_str line for symbol" };
  }
  const parts = m[1].split(",");
  const numAt = (i) => {
    const v = parts[i];
    if (v === undefined || v === "") return NaN;
    const x = parseFloat(String(v).replace(/,/g, ""));
    return Number.isFinite(x) ? x : NaN;
  };
  const last = numAt(3);
  if (!(last > 0)) {
    return { ok: false, error: "Sina quote: invalid or missing last price" };
  }
  const open = numAt(1);
  const prevClose = numAt(2);
  let high = numAt(4);
  let low = numAt(5);
  const volume = numAt(8);
  const amount = numAt(9);
  if (!(open > 0)) open = last;
  if (!(high > 0)) high = last;
  if (!(low > 0)) low = last;
  const name = String(parts[0] || "").trim();
  const code6 = q.slice(2);
  const date = String(parts[30] || "").trim() || null;
  const time = String(parts[31] || "").trim() || null;
  return {
    ok: true,
    row: {
      code: code6,
      name,
      last,
      open,
      high,
      low,
      prev_close: Number.isFinite(prevClose) ? prevClose : 0,
      volume: Number.isFinite(volume) ? volume : 0,
      amount: Number.isFinite(amount) ? amount : 0,
      time,
      date
    }
  };
}

function fetchSinaQuote(symbol) {
  try {
    const normalized = ensureExchangeSymbol(symbol);
    const q = symbolToTencentMarketCode(normalized);
    const url = `http://hq.sinajs.cn/list=${q}`;
    const body = curlGetBodySync(url, { headers: { Referer: "https://finance.sina.com.cn" } });
    return parseSinaHqStrBody(body, q);
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

function runPython(script, args, timeoutMs = PYTHON_SPOT_EM_TIMEOUT_MS) {
  try {
    const out = execFileSync(pythonCommand({ preferLocalVenv: true }), ["-c", script, ...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: PYTHON_MAX_BUFFER,
      env: getPythonSubprocessEnv()
    });
    const jsonLine = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{") && line.endsWith("}"))
      .pop();
    return JSON.parse(jsonLine || out);
  } catch (error) {
    if (error && error.code === "ETIMEDOUT") {
      throw new Error(`real-time python provider timed out after ${timeoutMs}ms`);
    }
    if (error && error.code === "ENOBUFS") {
      throw new Error("real-time python provider output exceeded maxBuffer");
    }
    throw error;
  }
}

function getQuoteSourcePriority(options = {}) {
  const useCase = String(options.useCase || "").trim();
  const profileCfg = useCase
    ? config.data_source_profiles && config.data_source_profiles[useCase] && config.data_source_profiles[useCase].quote
    : null;
  if (Array.isArray(profileCfg) && profileCfg.length) return profileCfg;
  const cfg = config.data_source_priority && config.data_source_priority.quote;
  if (Array.isArray(cfg) && cfg.length) return cfg;
  return DEFAULT_QUOTE_PRIORITY;
}

/** 东财 push2 单标的（轻量），优先于全市场 spot。 */
function fetchAkshareIndividualEmRow(symbolNormalized) {
  const plainCode = toPlainCode(symbolNormalized);
  const script = `
import json, sys
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare import failed: {e}"}))
    raise SystemExit(0)
symbol = sys.argv[1]
timeout_sec = float(sys.argv[2])
try:
    df = ak.stock_individual_info_em(symbol=symbol, timeout=timeout_sec)
    if df is None or df.empty:
        print(json.dumps({"ok": False, "error": "stock_individual_info_em returned empty"}))
        raise SystemExit(0)
    kv = {}
    cols = list(df.columns)
    ic = "item" if "item" in cols else cols[0]
    vc = "value" if "value" in cols else cols[1]
    for _, row in df.iterrows():
        k = row.get(ic) if hasattr(row, "get") else row[ic]
        v = row.get(vc) if hasattr(row, "get") else row[vc]
        if k is not None and str(k).strip():
            kv[str(k).strip()] = v

    def num(k, default=0.0):
        if k not in kv or kv[k] is None or kv[k] == "":
            return default
        try:
            return float(kv[k])
        except Exception:
            return default

    last = num("最新", 0.0)
    if last <= 0:
        print(json.dumps({"ok": False, "error": "stock_individual_info_em: missing 最新"}))
        raise SystemExit(0)
    name = str(kv.get("股票简称", "") or "")
    code = str(kv.get("股票代码", symbol) or symbol).zfill(6)
    o = num("今开", 0.0)
    h = num("最高", 0.0)
    lo = num("最低", 0.0)
    pc = num("昨收", 0.0)
    vol = num("成交量", 0.0)
    amt = num("成交额", 0.0)
    if o <= 0:
        o = last
    if h <= 0:
        h = last
    if lo <= 0:
        lo = last
    payload = {
        "code": code,
        "name": name,
        "last": last,
        "open": o,
        "high": h,
        "low": lo,
        "prev_close": pc,
        "volume": vol,
        "amount": amt,
        "time": "",
        "date": ""
    }
    print(json.dumps({"ok": True, "row": payload}, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"stock_individual_info_em failed: {e}"}, ensure_ascii=False))
`;
  return runPython(script, [plainCode, String(PYTHON_INDIVIDUAL_EM_TIMEOUT_MS / 1000)], PYTHON_INDIVIDUAL_EM_TIMEOUT_MS + 3000);
}

function fetchAkshareSpotRow(symbolNormalized) {
  const plainCode = toPlainCode(symbolNormalized);
  const script = `
import json, sys
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare import failed: {e}"}))
    raise SystemExit(0)
code = sys.argv[1]
try:
    import re
    def norm_code(x):
        s = str(x).strip()
        m = re.search(r"(\\d{6})", s)
        return m.group(1) if m else s.zfill(6)
    df = ak.stock_zh_a_spot()
    if df is None or df.empty:
        print(json.dumps({"ok": False, "error": "akshare stock_zh_a_spot returned empty dataframe"}))
        raise SystemExit(0)
    code_cols = ["代码", "code"]
    name_cols = ["名称", "name"]
    price_cols = ["最新价", "price", "当前价"]
    open_cols = ["今开", "open"]
    high_cols = ["最高", "high"]
    low_cols = ["最低", "low"]
    preclose_cols = ["昨收", "preclose", "昨收盘"]
    volume_cols = ["成交量", "volume"]
    amount_cols = ["成交额", "amount"]
    time_cols = ["更新时间", "time"]
    date_cols = ["日期", "date"]

    def pick(row, cols, default=None):
        for c in cols:
            if c in row and row[c] not in (None, ""):
                return row[c]
        return default

    code_col = next((c for c in code_cols if c in df.columns), None)
    if code_col is None:
        print(json.dumps({"ok": False, "error": "akshare spot: no code column found"}))
        raise SystemExit(0)

    match_df = df[df[code_col].astype(str).map(norm_code) == code]
    if match_df.empty:
        print(json.dumps({"ok": False, "error": f"no spot row for code {code}"}))
        raise SystemExit(0)

    row = match_df.iloc[0].to_dict()
    payload = {
        "code": norm_code(pick(row, code_cols, code)),
        "name": str(pick(row, name_cols, "")),
        "last": float(pick(row, price_cols, 0) or 0),
        "open": float(pick(row, open_cols, 0) or 0),
        "high": float(pick(row, high_cols, 0) or 0),
        "low": float(pick(row, low_cols, 0) or 0),
        "prev_close": float(pick(row, preclose_cols, 0) or 0),
        "volume": float(pick(row, volume_cols, 0) or 0),
        "amount": float(pick(row, amount_cols, 0) or 0),
        "time": str(pick(row, time_cols, "")),
        "date": str(pick(row, date_cols, ""))
    }
    print(json.dumps({"ok": True, "row": payload}, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare stock_zh_a_spot failed: {e}"}, ensure_ascii=False))
`;
  return runPython(script, [plainCode], PYTHON_SPOT_EM_TIMEOUT_MS);
}

function fetchAkshareSpotEmRow(symbolNormalized) {
  const plainCode = toPlainCode(symbolNormalized);
  const script = `
import json, sys
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare import failed: {e}"}))
    raise SystemExit(0)
code = sys.argv[1]
try:
    import re
    def norm_code(x):
        s = str(x).strip()
        m = re.search(r"(\\d{6})", s)
        return m.group(1) if m else s.zfill(6)
    df = ak.stock_zh_a_spot_em()
    if df is None or df.empty:
        print(json.dumps({"ok": False, "error": "akshare stock_zh_a_spot_em returned empty dataframe"}))
        raise SystemExit(0)
    code_cols = ["代码", "code"]
    name_cols = ["名称", "name"]
    price_cols = ["最新价", "price", "当前价"]
    open_cols = ["今开", "open"]
    high_cols = ["最高", "high"]
    low_cols = ["最低", "low"]
    preclose_cols = ["昨收", "preclose", "昨收盘"]
    volume_cols = ["成交量", "volume"]
    amount_cols = ["成交额", "amount"]

    def pick(row, cols, default=None):
        for c in cols:
            if c in row and row[c] not in (None, ""):
                return row[c]
        return default

    code_col = next((c for c in code_cols if c in df.columns), None)
    if code_col is None:
        print(json.dumps({"ok": False, "error": "akshare spot em: no code column found"}))
        raise SystemExit(0)

    match_df = df[df[code_col].astype(str).map(norm_code) == code]
    if match_df.empty:
        print(json.dumps({"ok": False, "error": f"no spot em row for code {code}"}))
        raise SystemExit(0)

    row = match_df.iloc[0].to_dict()
    payload = {
        "code": norm_code(pick(row, code_cols, code)),
        "name": str(pick(row, name_cols, "")),
        "last": float(pick(row, price_cols, 0) or 0),
        "open": float(pick(row, open_cols, 0) or 0),
        "high": float(pick(row, high_cols, 0) or 0),
        "low": float(pick(row, low_cols, 0) or 0),
        "prev_close": float(pick(row, preclose_cols, 0) or 0),
        "volume": float(pick(row, volume_cols, 0) or 0),
        "amount": float(pick(row, amount_cols, 0) or 0),
        "time": "",
        "date": ""
    }
    print(json.dumps({"ok": True, "row": payload}, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare stock_zh_a_spot_em failed: {e}"}, ensure_ascii=False))
`;
  return runPython(script, [plainCode], PYTHON_SPOT_EM_TIMEOUT_MS);
}

function callQuoteFetchOnce(source, normalized) {
  if (source === "sina") return fetchSinaQuote(normalized);
  if (source === "tencent") return fetchTencentQuote(normalized);
  if (source === "akshare_individual_em") return fetchAkshareIndividualEmRow(normalized);
  if (source === "akshare_spot_em") return fetchAkshareSpotEmRow(normalized);
  if (source === "akshare_spot") return fetchAkshareSpotRow(normalized);
  return { ok: false, error: `unsupported quote source: ${source}` };
}

function callQuoteWithRetries(source, normalized) {
  const attempts =
    source === "sina" || source === "tencent"
      ? QUOTE_MAX_ATTEMPTS_TENCENT
      : source === "akshare_individual_em"
        ? QUOTE_MAX_ATTEMPTS_INDIVIDUAL
        : source === "akshare_spot_em"
          ? QUOTE_MAX_ATTEMPTS_EM
          : source === "akshare_spot"
            ? 2
            : 2;
  let lastErr = "";
  for (let i = 0; i < attempts; i += 1) {
    try {
      const r = callQuoteFetchOnce(source, normalized);
      if (r && r.ok && r.row && Number.isFinite(Number(r.row.last)) && Number(r.row.last) > 0) {
        return { ok: true, row: r.row };
      }
      lastErr = (r && r.error) || "provider returned not ok";
    } catch (e) {
      lastErr = e.message || String(e);
    }
    if (i < attempts - 1) sleepSync(QUOTE_RETRY_BACKOFF_MS);
  }
  return { ok: false, error: lastErr };
}

function getRealSymbolData(symbol, _days = 1, options = {}) {
  if (config.data_mode === "mock") {
    throw new Error("data_mode=mock; real-time adapter is available only when data_mode is real_preferred or real_only");
  }
  const normalized = ensureExchangeSymbol(symbol);
  const errors = [];
  let row = null;
  let provider = null;
  for (const source of getQuoteSourcePriority(options)) {
    if (source === "mock") continue;
    const r = callQuoteWithRetries(source, normalized);
    if (r.ok) {
      row = r.row;
      provider = source === "sina" ? "sina_hq" : source;
      break;
    }
    errors.push(`${source}: ${r.error || "failed"}`);
  }
  if (!row) {
    throw new Error(errors.join(" | ") || "all real-time quote providers failed");
  }
  const pctChange =
    row.prev_close && Number.isFinite(row.prev_close) && row.prev_close !== 0
      ? (row.last - row.prev_close) / row.prev_close
      : null;

  const shaped = {
    symbol: normalized,
    name: row.name,
    last: row.last,
    open: row.open,
    high: row.high,
    low: row.low,
    prev_close: row.prev_close,
    volume: Math.round(row.volume || 0),
    amount: row.amount,
    pct_change: pctChange,
    date: row.date || null,
    time: row.time || null,
    provider: provider || "unknown_quote_provider"
  };

  return [shaped];
}

function getRealLatestBar(symbol, options = {}) {
  const rows = getRealSymbolData(symbol, 1, options);
  return rows[rows.length - 1];
}

function getRealMarketData(symbols, days = 1, options = {}) {
  return symbols.flatMap((symbol) => getRealSymbolData(symbol, days, options));
}

module.exports = {
  getRealSymbolData,
  getRealLatestBar,
  getRealMarketData,
  ensureExchangeSymbol
};
