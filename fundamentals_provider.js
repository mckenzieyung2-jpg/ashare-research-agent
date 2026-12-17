/**
 * Resilient fundamentals fetch with retry, stale cache, and bulk snapshot fallback.
 */
const config = require("./config.json");
const { execFileSync } = require("child_process");
const {
  fetchSymbolMeta,
  getSymbolMetaCached
} = require("./scanner_modes");
const { fetchMarketSnapshotBulk } = require("./scanner_pool_funnel");
const { getPythonSubprocessEnv } = require("./python_subprocess_env");

const ALT_FUNDAMENTALS_SCRIPT = `
import json, sys, os, math
for _k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
    os.environ.pop(_k, None)
try:
    import requests
    _orig_session_init = requests.sessions.Session.__init__
    def _session_init_no_env(self, *args, **kwargs):
        _orig_session_init(self, *args, **kwargs)
        self.trust_env = False
    requests.sessions.Session.__init__ = _session_init_no_env
except Exception:
    pass

symbol = sys.argv[1]
provider = sys.argv[2]

def clean_num(v):
    if v is False or v in (None, "", "-", "--", "None", "nan"):
        return None
    try:
        s = str(v).replace(",", "").replace("%", "").strip()
        if not s:
            return None
        mult = 1.0
        if "亿" in str(v):
            mult = 100000000.0
            s = s.replace("亿", "")
        elif "万" in str(v):
            mult = 10000.0
            s = s.replace("万", "")
        out = float(s) * mult
        if not math.isfinite(out):
            return None
        return out
    except Exception:
        return None

def pick(row, names):
    for name in names:
        for k, v in row.items():
            if name in str(k):
                n = clean_num(v)
                if n is not None:
                    return n
    return None

def latest_dict(df):
    if df is None or df.empty:
        return None
    if "报告期" in df.columns:
        try:
            df = df.sort_values("报告期", ascending=False)
        except Exception:
            pass
    return {str(k): v for k, v in df.iloc[0].to_dict().items()}

def parse_ths_new(df):
    if df is None or df.empty or "metric_name" not in df.columns:
        return None
    try:
        latest_date = sorted([str(x) for x in df["report_date"].dropna().unique()])[-1]
        sub = df[df["report_date"].astype(str) == latest_date]
    except Exception:
        sub = df
    values = {}
    for _, r in sub.iterrows():
        metric = str(r.get("metric_name", ""))
        values[metric] = r.get("value")
    def metric(*names):
        for name in names:
            n = clean_num(values.get(name))
            if n is not None:
                return n
        return None
    return {
        "roe": metric("index_weighted_avg_roe", "index_full_diluted_roe"),
        "revenue_growth": metric("calculate_operating_income_total_yoy_growth_ratio"),
        "net_profit_growth": metric("calculate_parent_holder_net_profit_yoy_growth_ratio", "deduct_net_profit_yoy_growth_ratio"),
        "gross_margin": metric("sale_gross_margin"),
        "net_margin": None,
        "operating_cashflow_quality": metric("index_per_operating_cash_flow_net")
    }

def emit(payload):
    print(json.dumps(payload, ensure_ascii=False))

try:
    import akshare as ak
    plain = str(symbol).split(".")[0].zfill(6)
    if provider == "ths":
        df = None
        err = None
        for fn_name in ("stock_financial_abstract_new_ths", "stock_financial_abstract_ths"):
            try:
                df = getattr(ak, fn_name)(symbol=plain)
                if df is not None and not df.empty:
                    break
            except Exception as e:
                err = e
                df = None
        row = latest_dict(df)
        parsed_new = parse_ths_new(df)
        if not row and not parsed_new:
            emit({"ok": False, "error": str(err or "empty_ths")})
            raise SystemExit(0)
        parsed_new = parsed_new or {}
        emit({
            "ok": True,
            "source": "akshare_ths_financial_abstract",
            "roe": parsed_new.get("roe") if parsed_new.get("roe") is not None else pick(row, ["净资产收益率", "ROE"]),
            "revenue_growth": parsed_new.get("revenue_growth") if parsed_new.get("revenue_growth") is not None else pick(row, ["营业总收入同比增长率", "营业收入同比增长率", "营收同比", "营业收入增长率"]),
            "net_profit_growth": parsed_new.get("net_profit_growth") if parsed_new.get("net_profit_growth") is not None else pick(row, ["净利润同比增长率", "归母净利润同比", "净利润增长率"]),
            "gross_margin": parsed_new.get("gross_margin") if parsed_new.get("gross_margin") is not None else pick(row, ["销售毛利率", "毛利率"]),
            "net_margin": parsed_new.get("net_margin") if parsed_new.get("net_margin") is not None else pick(row, ["销售净利率", "净利率"]),
            "operating_cashflow_quality": parsed_new.get("operating_cashflow_quality"),
            "industry": None,
            "pe": None,
            "pb": None,
            "total_market_cap": None,
            "float_market_cap": None
        })
        raise SystemExit(0)

    if provider == "sina_financial":
        df = ak.stock_financial_analysis_indicator(symbol=plain)
        row = latest_dict(df)
        if not row:
            emit({"ok": False, "error": "empty_sina_financial"})
            raise SystemExit(0)
        emit({
            "ok": True,
            "source": "akshare_sina_financial_analysis",
            "roe": pick(row, ["净资产收益率", "ROE"]),
            "revenue_growth": pick(row, ["主营业务收入增长率", "营业收入增长率", "营业收入同比"]),
            "net_profit_growth": pick(row, ["净利润增长率", "净利润同比"]),
            "gross_margin": pick(row, ["销售毛利率", "毛利率"]),
            "net_margin": pick(row, ["销售净利率", "净利率"]),
            "operating_cashflow_quality": None,
            "industry": None,
            "pe": None,
            "pb": None,
            "total_market_cap": None,
            "float_market_cap": None
        })
        raise SystemExit(0)

    emit({"ok": False, "error": "unknown_provider"})
except Exception as e:
    emit({"ok": False, "error": str(e)})
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickFromSnapshot(symbol, snapMap) {
  if (!snapMap || !(snapMap instanceof Map)) return null;
  const code = String(symbol || "").split(".")[0].padStart(6, "0");
  const snap = snapMap.get(code);
  if (!snap) return null;
  const pe = snap.pe ?? snap.pe_ttm ?? null;
  const pb = snap.pb ?? null;
  if (pe == null && pb == null && !snap.industry) return null;
  return {
    pe: pe ?? null,
    pb: pb ?? null,
    roe: snap.roe ?? null,
    industry: snap.industry ?? null,
    total_market_cap: snap.total_market_cap ?? null,
    float_market_cap: snap.float_market_cap ?? null,
    source: "eastmoney_bulk_snapshot",
    skipped: false
  };
}

function tryBulkSnapshot(symbol) {
  try {
    const bulk = fetchMarketSnapshotBulk();
    if (bulk.ok && bulk.map) {
      const fromBulk = pickFromSnapshot(symbol, bulk.map);
      if (fromBulk) return { ...fromBulk, fetch_path: "eastmoney_bulk_snapshot" };
    }
  } catch (_) {
    /* ignore bulk fallback errors */
  }
  return null;
}

function normalizeProviderPayload(parsed, provider) {
  if (!parsed || !parsed.ok) {
    return { skipped: true, reason: parsed?.error || `${provider}_unavailable`, provider };
  }
  const out = {
    skipped: false,
    source: parsed.source || provider,
    fetch_path: parsed.source || provider,
    provider,
    pe: parsed.pe ?? null,
    pb: parsed.pb ?? null,
    roe: parsed.roe ?? null,
    revenue_growth: parsed.revenue_growth ?? null,
    net_profit_growth: parsed.net_profit_growth ?? null,
    gross_margin: parsed.gross_margin ?? null,
    net_margin: parsed.net_margin ?? null,
    operating_cashflow_quality: parsed.operating_cashflow_quality ?? null,
    industry: parsed.industry ?? null,
    total_market_cap: parsed.total_market_cap ?? null,
    float_market_cap: parsed.float_market_cap ?? null
  };
  const usable = [
    out.pe,
    out.pb,
    out.roe,
    out.revenue_growth,
    out.net_profit_growth,
    out.gross_margin,
    out.net_margin,
    out.industry,
    out.total_market_cap
  ].some((v) => v !== null && v !== undefined && v !== "");
  if (!usable) return { skipped: true, reason: `${provider}_empty_fields`, provider };
  return out;
}

function fetchAlternativeFundamentals(symbol, provider) {
  const timeoutMs = Number(config.alpha_research?.fundamentals?.provider_timeout_ms || 18000);
  try {
    const out = execFileSync(process.env.PYTHON || "python3", ["-c", ALT_FUNDAMENTALS_SCRIPT, symbol, provider], {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: getPythonSubprocessEnv({ eastmoneyProxy: false })
    });
    const parsed = JSON.parse(String(out).trim().split("\n").pop());
    return normalizeProviderPayload(parsed, provider);
  } catch (e) {
    return { skipped: true, reason: e.message || String(e), provider };
  }
}

function isEastmoneyDerived(payload) {
  const marker = String(payload?.source || payload?.fetch_path || payload?.provider || "").toLowerCase();
  return marker.includes("eastmoney") || marker.includes("akshare_em");
}

async function fetchFundamentalsWithFallback(symbol, options = {}) {
  const retries = Math.max(1, Number(options.retries ?? config.alpha_research?.fundamentals?.retries ?? 3));
  const fCfg = config.alpha_research?.fundamentals || {};
  const allowEastmoney = options.allow_eastmoney ?? fCfg.allow_eastmoney === true;
  const preferBulkSnapshot = options.prefer_bulk_snapshot ?? fCfg.prefer_bulk_snapshot === true;

  const freshCache = getSymbolMetaCached(symbol);
  if (freshCache && !freshCache.skipped && (allowEastmoney || !isEastmoneyDerived(freshCache))) {
    return { ...freshCache, fetch_path: "symbol_meta_cache" };
  }

  const ths = fetchAlternativeFundamentals(symbol, "ths");
  if (ths && !ths.skipped) return ths;

  const sinaFinancial = fetchAlternativeFundamentals(symbol, "sina_financial");
  if (sinaFinancial && !sinaFinancial.skipped) return sinaFinancial;

  const fromBulk = preferBulkSnapshot ? tryBulkSnapshot(symbol) : null;
  if (fromBulk) return fromBulk;

  let lastErr = null;
  if (allowEastmoney) {
    for (let i = 0; i < retries; i += 1) {
      try {
        const meta = fetchSymbolMeta(symbol);
        if (meta && !meta.skipped) return { ...meta, fetch_path: "akshare_em_optional" };
        lastErr = meta?.reason || "meta_skipped";
      } catch (e) {
        lastErr = e.message || String(e);
      }
      if (i < retries - 1) await sleep(400 * (i + 1));
      const bulkRetry = preferBulkSnapshot ? tryBulkSnapshot(symbol) : null;
      if (bulkRetry) return bulkRetry;
    }
  } else {
    lastErr = [
      ths?.reason ? `ths:${ths.reason}` : null,
      sinaFinancial?.reason ? `sina_financial:${sinaFinancial.reason}` : null,
      "eastmoney_disabled"
    ].filter(Boolean).join("; ");
  }

  const stale = getSymbolMetaCached(symbol, { allowStale: true });
  if (stale && !stale.skipped && (allowEastmoney || !isEastmoneyDerived(stale))) {
    return { ...stale, fetch_path: "symbol_meta_cache_stale", stale: true };
  }

  const bulkFinal = allowEastmoney && preferBulkSnapshot ? tryBulkSnapshot(symbol) : null;
  if (bulkFinal) return bulkFinal;

  return {
    enabled: true,
    skipped: true,
    reason: lastErr || "fundamentals_unavailable",
    optional: options.optional !== false
  };
}

function compactFundamentalsSnapshot(raw) {
  if (!raw || raw.skipped) {
    return { skipped: true, reason: raw?.reason || "fundamentals_unavailable", optional: raw?.optional !== false };
  }
  const out = {
    skipped: false,
    source: raw.source || raw.fetch_path || null,
    optional: raw.optional !== false
  };
  if (raw.stale) out.stale = true;
  if (raw.fetch_path) out.fetch_path = raw.fetch_path;
  const fields = [
    "pe",
    "pb",
    "roe",
    "revenue_growth",
    "net_profit_growth",
    "gross_margin",
    "net_margin",
    "dividend_yield",
    "operating_cashflow_quality",
    "industry"
  ];
  let hasAny = false;
  for (const k of fields) {
    if (raw[k] != null && raw[k] !== "") {
      out[k] = raw[k];
      hasAny = true;
    }
  }
  if (raw.industry_relative && raw.industry_relative.available) {
    out.industry_relative = raw.industry_relative;
    hasAny = true;
  }
  if (!hasAny) {
    return { skipped: true, reason: "empty_fundamentals_fields", optional: true };
  }
  return out;
}

module.exports = {
  fetchFundamentalsWithFallback,
  compactFundamentalsSnapshot
};
