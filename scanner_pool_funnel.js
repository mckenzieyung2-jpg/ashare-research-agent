const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const config = require("./config.json");
const { getPythonSubprocessEnv } = require("./python_subprocess_env");
const { pythonCommand } = require("./python_exec");
const { getSymbolMetaCached } = require("./scanner_modes");
const { resolveTechMode, resolveEffectiveMinCap } = require("./tech_classifier");

const NAME_SECTOR_HINTS = [
  [/银行|农商/, "银行业"],
  [/证券|券商|建投/, "证券业"],
  [/保险|人寿|太保|平安(?!银行)/, "保险业"],
  [/电力|水电|核电|能源/, "公用事业"],
  [/石油|石化|海油|燃气/, "能源"],
  [/茅台|五粮|泸州|汾酒|啤酒|乳业|食品|消费/, "消费"],
  [/医药|制药|生物|药业/, "医药"],
  [/钢铁|有色|矿业|煤炭|神华/, "资源"],
  [/建筑|铁建|中铁|交建/, "建筑"],
  [/移动|联通|电信|通信/, "通信"],
  [/汽车|比亚迪|长安/, "汽车"],
  [/科技|芯片|半导体|软件|电子/, "科技"]
];

const PRE_SORT_BY_SET = new Set(["pct_chg", "amount", "turnover", "composite"]);
const SNAPSHOT_TTL_MS = 60_000;
const SNAPSHOT_TIMEOUT_MS = 60_000;
const HS300_TIMEOUT_MS = 25_000;
const PYTHON_MAX_BUFFER = 8 * 1024 * 1024;

let snapshotCache = null;

function getDefaultMaxSymbols() {
  const sc = config.scanner || {};
  const deep = Number(sc.deep_scan_size);
  if (Number.isFinite(deep) && deep > 0) return deep;
  const n = Number(sc.default_max_symbols);
  return Number.isInteger(n) && n > 0 ? n : 20;
}

function clampPoolSize(n, min, max, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(v)));
}

function pickConfigNum(options, camelKey, snakeKey, configKey, fallback) {
  const opts = options || {};
  const sc = config.scanner || {};
  const raw = opts[camelKey] ?? opts[snakeKey] ?? sc[configKey];
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function resolveFunnelConfig(options = {}) {
  const opts = options || {};
  const sc = config.scanner || {};
  const maxSymbolsRaw = opts.maxSymbols ?? opts.max_symbols;
  const maxSymbols =
    Number.isInteger(maxSymbolsRaw) && maxSymbolsRaw > 0 ? maxSymbolsRaw : getDefaultMaxSymbols();
  const preSortRaw = String(opts.preSortBy ?? opts.pre_sort_by ?? sc.pre_sort_by ?? "pct_chg")
    .trim()
    .toLowerCase();
  const preSortBy = PRE_SORT_BY_SET.has(preSortRaw) ? preSortRaw : "composite";
  const minAmountRaw = opts.minAmount ?? opts.min_amount ?? sc.min_amount ?? 50_000_000;
  const minAmount = Number.isFinite(Number(minAmountRaw)) ? Number(minAmountRaw) : 50_000_000;
  const scanPoolFallback = String(
    opts.scanPoolFallback ?? opts.scan_pool_fallback ?? sc.scan_pool_fallback ?? "hs300"
  )
    .trim()
    .toLowerCase();
  const maxSymbolsPerSectorRaw =
    opts.maxSymbolsPerSector ?? opts.max_symbols_per_sector ?? sc.max_symbols_per_sector ?? 3;
  const maxSymbolsPerSector =
    Number.isInteger(maxSymbolsPerSectorRaw) && maxSymbolsPerSectorRaw > 0
      ? maxSymbolsPerSectorRaw
      : 3;
  const prePoolSize = clampPoolSize(
    opts.prePoolSize ?? opts.pre_pool_size ?? sc.pre_pool_size,
    200,
    500,
    300
  );
  const deepScanSize = clampPoolSize(
    opts.deepScanSize ?? opts.deep_scan_size ?? sc.deep_scan_size ?? maxSymbolsRaw,
    50,
    100,
    80
  );
  const sourceRaw = opts.source ?? opts.data_source ?? null;
  const source =
    sourceRaw != null && String(sourceRaw).trim() !== "" ? String(sourceRaw).trim().toLowerCase() : null;
  return {
    maxSymbols,
    prePoolSize,
    deepScanSize,
    preSortBy,
    minAmount,
    scanPoolFallback,
    maxSymbolsPerSector,
    maxMarketCap: pickConfigNum(opts, "maxMarketCap", "max_market_cap", "max_market_cap", 500_000_000_000),
    minMarketCap: pickConfigNum(opts, "minMarketCap", "min_market_cap", "min_market_cap", 2_000_000_000),
    minTurnoverPct: pickConfigNum(opts, "minTurnoverPct", "min_turnover_pct", "min_turnover_pct", 0.35),
    watchlist: normalizeWatchlist(opts.watchlist ?? opts.watchlist_symbols ?? sc.watchlist_symbols),
    source
  };
}

const BULK_SOURCE_SET = new Set(["sina", "tencent", "eastmoney"]);

function resolvePreferredBulkSource(options = {}) {
  const explicit = String(options.source || "").trim().toLowerCase();
  if (BULK_SOURCE_SET.has(explicit)) return explicit;
  const cfg = String(config.akshare_source || "sina").trim().toLowerCase();
  if (BULK_SOURCE_SET.has(cfg)) return cfg;
  return "sina";
}

function buildBulkSnapshotAttempts(preferred) {
  const sc = config.scanner || {};
  const attempts = [];

  if (preferred === "sina") {
    attempts.push({ fn: fetchSinaSpotBulk, label: "akshare_stock_zh_a_spot_sina" });
  } else if (preferred === "tencent") {
    // AkShare 无腾讯全市场 bulk；漏斗初筛用新浪 spot，日线 K 线 fallback 腾讯。
    attempts.push({ fn: fetchSinaSpotBulk, label: "akshare_stock_zh_a_spot_sina_funnel_for_tencent" });
  } else if (preferred === "eastmoney") {
    attempts.push({ fn: fetchEastmoneyAkshareSpotBulk, label: "akshare_stock_zh_a_spot_em" });
    attempts.push({ fn: fetchEastmoneySnapshotBulk, label: "eastmoney_push2delay_clist" });
    attempts.push({ fn: fetchSinaSpotBulk, label: "akshare_stock_zh_a_spot_sina" });
    return attempts;
  }

  if (sc.allow_eastmoney_bulk_fallback === true) {
    attempts.push({ fn: fetchEastmoneyAkshareSpotBulk, label: "akshare_stock_zh_a_spot_em" });
    attempts.push({ fn: fetchEastmoneySnapshotBulk, label: "eastmoney_push2delay_clist" });
  }
  return attempts;
}

function normalizeWatchlist(raw) {
  const src = raw ?? config.scanner?.watchlist_symbols ?? [];
  return (Array.isArray(src) ? src : [])
    .map((s) => String(s || "").toUpperCase().trim())
    .filter(Boolean);
}

function runPython(script, args = [], timeoutMs = SNAPSHOT_TIMEOUT_MS, envOptions = {}) {
  try {
    const out = execFileSync(pythonCommand({ preferLocalVenv: true }), ["-c", script, ...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: PYTHON_MAX_BUFFER,
      env: getPythonSubprocessEnv(envOptions)
    });
    const jsonLine = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{") && line.endsWith("}"))
      .pop();
    return JSON.parse(jsonLine || out);
  } catch (error) {
    if (error && error.code === "ETIMEDOUT") {
      throw new Error(`scanner pool funnel python timed out after ${timeoutMs}ms`);
    }
    if (error && error.code === "ENOBUFS") {
      throw new Error("scanner pool funnel python output exceeded maxBuffer");
    }
    throw error;
  }
}

function parseNumericField(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const s = String(raw).replace(/,/g, "").replace(/%/g, "").trim();
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseMarketCapField(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const s = String(raw).replace(/,/g, "").trim();
  if (/亿/.test(s)) {
    const n = parseNumericField(s.replace(/亿/g, ""));
    return n != null ? n * 100_000_000 : null;
  }
  if (/万/.test(s)) {
    const n = parseNumericField(s.replace(/万/g, ""));
    return n != null ? n * 10_000 : null;
  }
  return parseNumericField(s);
}

function rowsToSnapshotMap(rows, source) {
  const map = new Map();
  for (const row of rows || []) {
    const code = String(row.code || "").padStart(6, "0");
    map.set(code, {
      pct_chg: parseNumericField(row.pct_chg),
      amount: parseNumericField(row.amount),
      turnover: parseNumericField(row.turnover),
      pe: parseNumericField(row.pe),
      pb: parseNumericField(row.pb),
      roe: parseNumericField(row.roe),
      industry: row.industry != null && String(row.industry).trim() !== "" ? String(row.industry).trim() : null,
      total_market_cap: parseMarketCapField(row.total_market_cap),
      float_market_cap: parseMarketCapField(row.float_market_cap)
    });
  }
  return map;
}

const EASTMONEY_BULK_SNAPSHOT_SCRIPT = `
import json
import math
try:
    import requests
    import concurrent.futures
except Exception as e:
    print(json.dumps({"ok": False, "error": f"requests/concurrent import failed: {e}"}))
    raise SystemExit(0)
try:
    endpoint = ${JSON.stringify(config.eastmoney_bulk_endpoint || "https://push2delay.eastmoney.com/api/qt/clist/get")}
    params = {
        "pn": "1",
        "pz": "6000",
        "po": "1",
        "np": "1",
        "ut": "bd1d9ddb04089700cf9c27f6f7426281",
        "fltt": "2",
        "invt": "2",
        "fid": "f12",
        "fs": "m:0 t:6,m:0 t:80,m:1 t:2,m:1 t:23,m:0 t:81 s:2048",
        "fields": "f2,f3,f6,f8,f9,f12,f14,f20,f21,f23,f37,f100",
    }
    headers = {
        "User-Agent": "Mozilla/5.0",
        "Referer": "https://quote.eastmoney.com/center/gridlist.html",
    }
    request_timeout = 30
    max_workers = 8

    def industry_text(raw):
        if raw is None:
            return None
        s = str(raw).strip()
        if not s or s in ("-", "--"):
            return None
        return s

    def fetch_page(session, page_params):
        resp = session.get(endpoint, params=page_params, headers=headers, timeout=request_timeout)
        resp.raise_for_status()
        payload = resp.json()
        data = payload.get("data") or {}
        return list(data.get("diff") or []), int(data.get("total") or 0), payload.get("rc")

    session = requests.Session()
    rows_raw, total, rc = fetch_page(session, params)
    if total <= 0 or not rows_raw:
        print(json.dumps({"ok": False, "error": f"eastmoney bulk endpoint returned empty payload: rc={rc}"}))
        raise SystemExit(0)

    page_size = max(len(rows_raw), 1)
    if len(rows_raw) < total:
        # EM caps each response (~100 rows) even when pz=6000; fetch remaining pages in parallel.
        effective_pz = str(min(page_size, 100))
        pages = max(1, int(math.ceil(total / int(effective_pz))))
        if pages > 1:
            def page_params_for(pn):
                p = dict(params)
                p["pn"] = str(pn)
                p["pz"] = effective_pz
                return p

            with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
                for chunk in pool.map(lambda pn: fetch_page(session, page_params_for(pn))[0], range(2, pages + 1)):
                    rows_raw.extend(chunk)

    rows = []
    seen = set()
    for d in rows_raw:
        code = str(d.get("f12") or "").zfill(6)
        if not code.isdigit():
            continue
        if code in seen:
            continue
        seen.add(code)
        rows.append({
            "code": code,
            "pct_chg": d.get("f3"),
            "amount": d.get("f6"),
            "turnover": d.get("f8"),
            "pe": d.get("f9"),
            "pb": d.get("f23"),
            "roe": d.get("f37"),
            "industry": industry_text(d.get("f100")),
            "total_market_cap": d.get("f20"),
            "float_market_cap": d.get("f21")
        })
    print(json.dumps({
        "ok": True,
        "rows": rows,
        "source": "eastmoney_push2delay_clist",
        "meta": {"total": total, "fetched": len(rows), "single_shot": len(rows_raw) >= total}
    }, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"eastmoney push2delay clist failed: {e}"}, ensure_ascii=False))
`;

function runEastmoneyBulkSnapshot(envOptions = {}) {
  return runPython(EASTMONEY_BULK_SNAPSHOT_SCRIPT, [], SNAPSHOT_TIMEOUT_MS, envOptions);
}

function fetchEastmoneySnapshotBulk() {
  if (config.akshare_eastmoney_use_proxy && config.akshare_eastmoney_proxy) {
    const proxied = runEastmoneyBulkSnapshot({ eastmoneyProxy: true });
    if (proxied?.ok) return proxied;
  }
  return runEastmoneyBulkSnapshot({});
}

function runAkshareSpotBulk(akFn, sourceLabel, envOptions = {}) {
  const script = `
import json
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare import failed: {e}"}))
    raise SystemExit(0)
COL = {
    "code": ["代码", "code"],
    "pct_chg": ["涨跌幅", "pct_chg", "changepercent"],
    "amount": ["成交额", "amount"],
    "turnover": ["换手率", "turnover"],
    "pe": ["市盈率-动态", "市盈率", "pe", "PE(TTM)"],
    "pb": ["市净率", "pb"],
    "total_market_cap": ["总市值", "total_market_cap"],
    "float_market_cap": ["流通市值", "float_market_cap"],
    "industry": ["行业", "industry", "所属行业"],
}
def pick(d, keys):
    for k in keys:
        if k in d and d[k] not in (None, "", "-", "--"):
            return d[k]
    return None
try:
    df = getattr(ak, "${akFn}")()
    if df is None or df.empty:
        print(json.dumps({"ok": False, "error": "akshare ${akFn} returned empty dataframe"}))
        raise SystemExit(0)
    rows = []
    for _, row in df.iterrows():
        d = row.to_dict()
        raw_code = str(pick(d, COL["code"]) or "")
        import re
        m = re.search(r"(\\d{6})", raw_code)
        code = m.group(1) if m else raw_code.zfill(6)
        if not re.fullmatch(r"\\d{6}", code):
            continue
        if not code.startswith(("60", "68", "00", "30")):
            continue
        rows.append({
            "code": code,
            "pct_chg": pick(d, COL["pct_chg"]),
            "amount": pick(d, COL["amount"]),
            "turnover": pick(d, COL["turnover"]),
            "pe": pick(d, COL["pe"]),
            "pb": pick(d, COL["pb"]),
            "total_market_cap": pick(d, COL["total_market_cap"]),
            "float_market_cap": pick(d, COL["float_market_cap"]),
            "industry": pick(d, COL["industry"]),
        })
    print(json.dumps({"ok": True, "rows": rows, "source": "${sourceLabel}"}, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare ${akFn} failed: {e}"}, ensure_ascii=False))
`;
  return runPython(script, [], SNAPSHOT_TIMEOUT_MS, envOptions);
}

/** 新浪全市场 spot：换手率/PE/市值齐全，非东财 push2 */
function fetchSinaSpotBulk() {
  return runAkshareSpotBulk("stock_zh_a_spot", "akshare_stock_zh_a_spot_sina");
}

/** 东财全市场 spot（AkShare 封装），非 push2delay 直连 */
function fetchEastmoneyAkshareSpotBulk() {
  const envOptions =
    config.akshare_eastmoney_use_proxy && config.akshare_eastmoney_proxy ? { eastmoneyProxy: true } : {};
  return runAkshareSpotBulk("stock_zh_a_spot_em", "akshare_stock_zh_a_spot_em", envOptions);
}

function fetchAkshareSpotBulk(preferredSource = "tencent") {
  const tag = String(preferredSource).toLowerCase();
  if (tag === "eastmoney") return fetchEastmoneyAkshareSpotBulk();
  return fetchSinaSpotBulk();
}

/** @deprecated use fetchSinaSpotBulk */
function fetchTencentSnapshotBulk() {
  return fetchSinaSpotBulk();
}

function attemptBulkSnapshot(fetchFn, label) {
  try {
    const result = fetchFn();
    if (!result?.ok) {
      return { ok: false, error: result?.error || `${label} failed` };
    }
    const map = rowsToSnapshotMap(result.rows, result.source);
    if (map.size === 0) {
      return { ok: false, error: `${label} returned empty snapshot map` };
    }
    return { ok: true, map, source: result.source || label };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

function fetchMarketSnapshotBulk(forceRefresh = false, options = {}) {
  const now = Date.now();
  const preferred = resolvePreferredBulkSource(options);
  const cacheKey = preferred;
  if (
    !forceRefresh &&
    snapshotCache &&
    snapshotCache.cacheKey === cacheKey &&
    now - snapshotCache.fetchedAt < SNAPSHOT_TTL_MS
  ) {
    return {
      ok: true,
      map: snapshotCache.map,
      source: snapshotCache.source,
      preferred_source: preferred,
      cached: true
    };
  }

  const attempts = buildBulkSnapshotAttempts(preferred);
  let lastError = null;
  const tried = [];
  for (const { fn, label } of attempts) {
    tried.push(label);
    const attempt = attemptBulkSnapshot(fn, label);
    if (attempt.ok) {
      snapshotCache = { map: attempt.map, source: attempt.source, fetchedAt: now, cacheKey };
      return {
        ok: true,
        map: attempt.map,
        source: attempt.source,
        preferred_source: preferred,
        snapshot_attempts: tried,
        cached: false
      };
    }
    lastError = attempt.error;
  }

  return {
    ok: false,
    error: lastError || "snapshot bulk fetch failed",
    map: new Map(),
    source: null,
    preferred_source: preferred,
    snapshot_attempts: tried,
    cached: false
  };
}

function fetchHs300FallbackPool() {
  const script = `
import json
try:
    import baostock as bs
except Exception as e:
    print(json.dumps({"ok": False, "error": f"baostock import failed: {e}"}))
    raise SystemExit(0)
try:
    lg = bs.login()
    if lg is None:
        print(json.dumps({"ok": False, "error": "baostock login returned None (network or service unavailable)"}))
        raise SystemExit(0)
    if lg.error_code != "0":
        print(json.dumps({"ok": False, "error": f"baostock login failed: {lg.error_msg}"}))
        raise SystemExit(0)
    rs = bs.query_hs300_stocks()
    rows = []
    while rs.error_code == "0" and rs.next():
        row = rs.get_row_data()
        if len(row) >= 2:
            code = str(row[1]).zfill(6)
            name = str(row[2]) if len(row) > 2 else code
            rows.append({"code": code, "name": name})
    bs.logout()
    if not rows:
        print(json.dumps({"ok": False, "error": "baostock hs300 returned no rows"}))
        raise SystemExit(0)
    print(json.dumps({"ok": True, "rows": rows, "source": "baostock_query_hs300_stocks"}, ensure_ascii=False))
except Exception as e:
    try:
        bs.logout()
    except Exception:
        pass
    print(json.dumps({"ok": False, "error": f"baostock hs300 failed: {e}"}, ensure_ascii=False))
`;
  const result = runPython(script, [], HS300_TIMEOUT_MS);
  if (result.ok && Array.isArray(result.rows) && result.rows.length) {
    return { ok: true, rows: result.rows, source: result.source || "baostock_query_hs300_stocks" };
  }
  return { ok: false, error: result.error || "hs300 fetch failed", rows: [] };
}

function readLocalPoolFileRows() {
  const raw = String(config.scanner_pool_file || "").trim();
  if (!raw) return null;
  const filePath = path.isAbsolute(raw) ? raw : path.join(__dirname, raw);
  try {
    if (!fs.existsSync(filePath)) return null;
    const json = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(json) ? json : null;
  } catch (_) {
    return null;
  }
}

function sortKeyForItem(item, preSortBy) {
  const snap = item._snapshot || {};
  if (preSortBy === "composite") {
    const pct = Number.isFinite(snap.pct_chg) ? snap.pct_chg : -999;
    const amt = Number.isFinite(snap.amount) ? snap.amount : 0;
    return pct * 0.55 + Math.log10(Math.max(amt, 1)) * 4.5;
  }
  const val = snap[preSortBy];
  return Number.isFinite(val) ? val : Number.NEGATIVE_INFINITY;
}

function mergeWatchlistPins(ranked, enriched, watchlist, maxSymbols, pinReason = "watchlist_config") {
  if (!watchlist.length) {
    return { pool: ranked.slice(0, maxSymbols), watchlist_pinned: [], watchlist_missing: [], pinned_reasons: {} };
  }
  const bySym = new Map();
  for (const item of enriched) {
    if (item.symbol) bySym.set(String(item.symbol).toUpperCase(), item);
  }
  const pinned = [];
  const pinnedReasons = {};
  for (const sym of watchlist) {
    const item = bySym.get(sym);
    if (item) {
      pinned.push({ ...item, _watchlist_pin: true, watchlist_pinned: true, pinned_reason: pinReason });
      pinnedReasons[sym] = pinReason;
    }
  }
  const pinnedSet = new Set(pinned.map((p) => p.symbol));
  const rest = ranked.filter((i) => !pinnedSet.has(i.symbol));
  const merged = [...pinned, ...rest];
  const cap = Math.max(maxSymbols, pinned.length);
  return {
    pool: merged.slice(0, cap),
    watchlist_pinned: pinned.map((p) => p.symbol),
    watchlist_missing: watchlist.filter((s) => !bySym.has(s)),
    pinned_reasons: pinnedReasons
  };
}

function normalizeSector(raw) {
  const s = String(raw || "").trim();
  return s || "unknown";
}

function inferSectorFromName(name) {
  const n = String(name || "");
  for (const [re, sector] of NAME_SECTOR_HINTS) {
    if (re.test(n)) return sector;
  }
  return null;
}

function resolveItemSector(item) {
  const industry = item._snapshot?.industry || item.industry;
  if (industry && String(industry).trim()) return normalizeSector(industry);
  const inferred = inferSectorFromName(item.name);
  if (inferred) return inferred;
  return "unknown";
}

function resolveItemMarketCap(item) {
  const snap = item._snapshot || {};
  const cap = snap.float_market_cap ?? snap.total_market_cap;
  return Number.isFinite(cap) ? cap : null;
}

function applyElasticityFilters(enriched, cfg, enabled) {
  const skipped = { mega_cap: 0, micro_cap: 0, zombie_turnover: 0, missing_cap: 0, missing_turnover: 0 };
  if (!enabled) {
    return { pool: enriched, skipped, after_elasticity: enriched.length };
  }

  const techMode = resolveTechMode();
  const poolHasCap = enriched.some((item) => resolveItemMarketCap(item) != null);
  const poolHasTurnover = enriched.some((item) => Number.isFinite(item._snapshot?.turnover));
  const kept = [];

  for (const item of enriched) {
    const snap = item._snapshot || {};
    const cap = resolveItemMarketCap(item);
    const minMarketCap = resolveEffectiveMinCap(item, cfg.minMarketCap, techMode);
    if (poolHasCap) {
      if (cap != null) {
        if (cfg.maxMarketCap > 0 && cap > cfg.maxMarketCap) {
          skipped.mega_cap += 1;
          continue;
        }
        if (minMarketCap > 0 && cap < minMarketCap) {
          skipped.micro_cap += 1;
          continue;
        }
      } else if (cfg.maxMarketCap > 0 || minMarketCap > 0) {
        skipped.missing_cap += 1;
        continue;
      }
    }

    if (poolHasTurnover) {
      const turnover = snap.turnover;
      if (!Number.isFinite(turnover)) {
        skipped.missing_turnover += 1;
        continue;
      }
      if (turnover < cfg.minTurnoverPct) {
        skipped.zombie_turnover += 1;
        continue;
      }
    }

    kept.push(item);
  }

  return { pool: kept, skipped, after_elasticity: kept.length };
}

function pickWithSectorCap(ranked, maxSymbols, maxPerSector) {
  const sectorCounter = {};
  const picked = [];
  let sectorSkippedCount = 0;
  for (const item of ranked) {
    if (picked.length >= maxSymbols) break;
    const sector = resolveItemSector(item);
    const count = sectorCounter[sector] || 0;
    if (count >= maxPerSector) {
      sectorSkippedCount += 1;
      continue;
    }
    sectorCounter[sector] = count + 1;
    picked.push(item);
  }

  if (picked.length < maxSymbols && sectorSkippedCount > 0) {
    const pickedSet = new Set(picked);
    for (const item of ranked) {
      if (picked.length >= maxSymbols) break;
      if (pickedSet.has(item)) continue;
      picked.push(item);
      pickedSet.add(item);
      const sector = resolveItemSector(item);
      sectorCounter[sector] = (sectorCounter[sector] || 0) + 1;
    }
  }

  return {
    pool: picked,
    sector_distribution: sectorCounter,
    sector_skipped_count: sectorSkippedCount,
    max_symbols_per_sector: maxPerSector
  };
}

async function backfillSnapshotMetaForCandidates(ranked, maxSymbols, prefetchSymbolMeta) {
  const allowLiveMetaBackfill = config.scanner?.fundamentals_cache?.allow_live_meta_backfill === true;
  const limit = Math.max(maxSymbols * 5, maxSymbols);
  const targets = ranked.slice(0, limit);
  const targetSymbols = new Set(targets.map((t) => t.symbol));
  const needsMeta = targets.filter((item) => {
    const snap = item._snapshot || {};
    return (
      !snap.industry ||
      (!Number.isFinite(snap.pe) && !Number.isFinite(snap.pb) && !Number.isFinite(snap.roe)) ||
      (!Number.isFinite(snap.float_market_cap) && !Number.isFinite(snap.total_market_cap)) ||
      !Number.isFinite(snap.turnover)
    );
  });
  if (!needsMeta.length) return { ranked, metaBackfilled: false };

  let metaMap = new Map();
  if (allowLiveMetaBackfill && prefetchSymbolMeta && typeof prefetchSymbolMeta === "function") {
    const symbols = [...new Set(needsMeta.map((t) => t.symbol).filter(Boolean))];
    metaMap = await prefetchSymbolMeta(symbols, 3);
  }

  let backfilledCount = 0;
  const merged = ranked.map((item) => {
    if (!targetSymbols.has(item.symbol)) return item;
    const snap = { ...(item._snapshot || {}) };
    let live = metaMap.get(item.symbol);
    if (!live || live.skipped) {
      live = getSymbolMetaCached(item.symbol, { allowStale: true });
    }
    if (!live || live.skipped) return item;
    let changed = false;
    if (!snap.industry && live.industry) {
      snap.industry = live.industry;
      changed = true;
    }
    if (!Number.isFinite(snap.float_market_cap) && Number.isFinite(live.float_market_cap)) {
      snap.float_market_cap = live.float_market_cap;
      changed = true;
    }
    if (!Number.isFinite(snap.total_market_cap) && Number.isFinite(live.total_market_cap)) {
      snap.total_market_cap = live.total_market_cap;
      changed = true;
    }
    if (!Number.isFinite(snap.pe) && Number.isFinite(live.pe)) {
      snap.pe = live.pe;
      changed = true;
    }
    if (!Number.isFinite(snap.pb) && Number.isFinite(live.pb)) {
      snap.pb = live.pb;
      changed = true;
    }
    if (!Number.isFinite(snap.roe) && Number.isFinite(live.roe)) {
      snap.roe = live.roe;
      changed = true;
    }
    if (!changed) return item;
    backfilledCount += 1;
    return {
      ...item,
      industry: snap.industry || item.industry || null,
      _snapshot: snap
    };
  });

  return { ranked: merged, metaBackfilled: backfilledCount > 0 };
}

function snapshotHasElasticityFields(snapMap) {
  if (!snapMap || snapMap.size === 0) return false;
  for (const snap of snapMap.values()) {
    if (
      Number.isFinite(snap.float_market_cap) ||
      Number.isFinite(snap.total_market_cap) ||
      Number.isFinite(snap.turnover)
    ) {
      return true;
    }
  }
  return false;
}

function poolHasElasticityFields(pool) {
  return pool.some((item) => {
    const snap = item._snapshot || {};
    return (
      Number.isFinite(snap.float_market_cap) ||
      Number.isFinite(snap.total_market_cap) ||
      Number.isFinite(snap.turnover)
    );
  });
}

function buildTopPreview(pool, preSortBy, limit = 5) {
  return pool.slice(0, limit).map((item) => ({
    symbol: item.symbol,
    name: item.name,
    industry: item._snapshot?.industry || item.industry || null,
    pct_chg: item._snapshot?.pct_chg ?? null,
    amount: item._snapshot?.amount ?? null,
    turnover: item._snapshot?.turnover ?? null,
    market_cap: resolveItemMarketCap(item),
    pre_sort_key: preSortBy
  }));
}

function stripSnapshotFields(pool) {
  return pool.map(({ _snapshot, ...rest }) => rest);
}

async function applyScannerPoolFunnel(pool, options = {}, helpers = {}) {
  const cfg = resolveFunnelConfig(options);
  const inputCount = (pool || []).length;
  const meta = {
    pre_sort_by: cfg.preSortBy,
    min_amount: cfg.minAmount,
    max_symbols: cfg.maxSymbols,
    pre_pool_size: cfg.prePoolSize,
    deep_scan_size: cfg.deepScanSize,
    max_symbols_per_sector: cfg.maxSymbolsPerSector,
    max_market_cap: cfg.maxMarketCap,
    min_market_cap: cfg.minMarketCap,
    min_turnover_pct: cfg.minTurnoverPct,
    input_count: inputCount,
    after_liquidity: 0,
    pre_pool_count: 0,
    after_elasticity: 0,
    deep_scan_count: 0,
    output_count: 0,
    snapshot_attempts: null,
    snapshot_source: null,
    bulk_snapshot_preference: cfg.source || resolvePreferredBulkSource(cfg),
    snapshot_ok: false,
    snapshot_cached: false,
    fallback_used: null,
    elasticity_skipped: { mega_cap: 0, micro_cap: 0, zombie_turnover: 0 },
    sector_distribution: {},
    sector_skipped_count: 0,
    top_preview: []
  };

  if (!inputCount) {
    return { pool: [], meta };
  }

  let snapMap = options.snapshotMap instanceof Map ? options.snapshotMap : null;

  if (!snapMap) {
    const snapshot = fetchMarketSnapshotBulk(false, cfg);
    meta.snapshot_ok = snapshot.ok;
    meta.snapshot_source = snapshot.source;
    meta.bulk_snapshot_preference = snapshot.preferred_source || meta.bulk_snapshot_preference;
    meta.snapshot_attempts = snapshot.snapshot_attempts || null;
    meta.snapshot_cached = !!snapshot.cached;
    snapMap = snapshot.ok ? snapshot.map : new Map();
  } else {
    meta.snapshot_ok = true;
    meta.snapshot_source = "snapshotMap_override";
    meta.snapshot_cached = false;
  }

  let workingPool = pool;

  if (!meta.snapshot_ok && !options.snapshotMap) {
    meta.snapshot_fallback_note = "kept_original_pool";
  }

  const enriched = [];
  for (const item of workingPool) {
    const code = String(item.code || (item.symbol && item.symbol.split(".")[0]) || "")
      .padStart(6, "0");
    const snap = snapMap.get(code) || {
      pct_chg: null,
      amount: null,
      turnover: null,
      industry: null,
      total_market_cap: null,
      float_market_cap: null
    };
    enriched.push({ ...item, _snapshot: snap });
  }

  let afterLiquidity = enriched;
  if (snapMap.size > 0) {
    afterLiquidity = enriched.filter((item) => {
      const amt = item._snapshot?.amount;
      if (!Number.isFinite(amt)) return false;
      return amt >= cfg.minAmount;
    });
  }

  meta.after_liquidity = afterLiquidity.length;

  let ranked = afterLiquidity;
  if (snapMap.size > 0) {
    ranked = [...afterLiquidity].sort((a, b) => sortKeyForItem(b, cfg.preSortBy) - sortKeyForItem(a, cfg.preSortBy));
  }

  const backfill = await backfillSnapshotMetaForCandidates(ranked, cfg.maxSymbols, helpers.prefetchSymbolMeta);
  ranked = backfill.ranked;
  meta.meta_backfilled = backfill.metaBackfilled;

  const hasElasticityData = snapshotHasElasticityFields(snapMap) || poolHasElasticityFields(ranked);
  const elasticity = applyElasticityFilters(ranked, cfg, hasElasticityData);
  meta.after_elasticity = elasticity.after_elasticity;
  meta.elasticity_skipped = elasticity.skipped;
  ranked = elasticity.pool;

  const prePoolPick = pickWithSectorCap(ranked, cfg.prePoolSize, cfg.maxSymbolsPerSector);
  meta.pre_pool_count = prePoolPick.pool.length;
  meta.pre_pool_sector_distribution = prePoolPick.sector_distribution;

  const prePoolRanked = [...prePoolPick.pool].sort(
    (a, b) => sortKeyForItem(b, cfg.preSortBy) - sortKeyForItem(a, cfg.preSortBy)
  );
  const deepPick = pickWithSectorCap(prePoolRanked, cfg.deepScanSize, cfg.maxSymbolsPerSector);
  ranked = deepPick.pool;
  meta.deep_scan_count = deepPick.pool.length;

  const sectorPick = pickWithSectorCap(ranked, cfg.maxSymbols, cfg.maxSymbolsPerSector);
  const pinReason = String(config.scanner?.watchlist_pin_reason || "watchlist_config");
  const pinMerge = mergeWatchlistPins(sectorPick.pool, enriched, cfg.watchlist, cfg.maxSymbols, pinReason);
  const capped = pinMerge.pool.map(({ _watchlist_pin, ...rest }) =>
    _watchlist_pin
      ? { ...rest, watchlist_pinned: true, pinned_reason: pinReason }
      : rest
  );
  meta.output_count = capped.length;
  meta.sector_distribution = deepPick.sector_distribution;
  meta.sector_skipped_count = deepPick.sector_skipped_count + prePoolPick.sector_skipped_count;
  meta.watchlist_pinned = pinMerge.watchlist_pinned;
  meta.watchlist_missing = pinMerge.watchlist_missing;
  meta.pinned_reasons = pinMerge.pinned_reasons;
  meta.top_preview = buildTopPreview(capped, cfg.preSortBy);

  return { pool: stripSnapshotFields(capped), meta };
}

function clearSnapshotCacheForTests() {
  snapshotCache = null;
}

module.exports = {
  PRE_SORT_BY_SET,
  getDefaultMaxSymbols,
  resolveFunnelConfig,
  fetchMarketSnapshotBulk,
  resolvePreferredBulkSource,
  buildBulkSnapshotAttempts,
  fetchSinaSpotBulk,
  fetchEastmoneyAkshareSpotBulk,
  fetchAkshareSpotBulk,
  fetchHs300FallbackPool,
  normalizeSector,
  inferSectorFromName,
  resolveItemSector,
  applyElasticityFilters,
  pickWithSectorCap,
  mergeWatchlistPins,
  normalizeWatchlist,
  applyScannerPoolFunnel,
  clearSnapshotCacheForTests,
  parseNumericField,
  parseMarketCapField
};
