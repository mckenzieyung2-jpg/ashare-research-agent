const { execFileSync } = require("child_process");
const config = require("./config.json");
const { getPythonSubprocessEnv } = require("./python_subprocess_env");
const { pythonCommand } = require("./python_exec");
const { resolveTechMode, classifyTechStock } = require("./tech_classifier");

const ETF_CACHE_TTL_MS = 20 * 60 * 1000;
const LHB_CACHE_TTL_MS = 30 * 60 * 1000;
const PYTHON_TIMEOUT_MS = 45_000;
const PYTHON_MAX_BUFFER = 8 * 1024 * 1024;

const TECH_ETF_KEYWORDS = ["半导体", "芯片", "软件", "新能源", "科创", "人工智能", "光伏", "锂电"];

let etfCache = null;
const lhbCache = new Map();

function runPython(script, args = [], timeoutMs = PYTHON_TIMEOUT_MS) {
  try {
    const out = execFileSync(pythonCommand({ preferLocalVenv: true }), ["-c", script, ...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: PYTHON_MAX_BUFFER,
      env: getPythonSubprocessEnv({ eastmoneyProxy: config.akshare_eastmoney_use_proxy !== false })
    });
    const line = String(out || "")
      .trim()
      .split("\n")
      .filter(Boolean)
      .pop();
    return line ? JSON.parse(line) : { ok: false, error: "empty python output" };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

function normalizeSymbolCode(symbol) {
  return String(symbol || "")
    .replace(/\.(SH|SZ)$/i, "")
    .replace(/\D/g, "")
    .slice(-6);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

const ETF_FLOW_SCRIPT = `
import json, sys
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": f"akshare import failed: {e}"}))
    raise SystemExit(0)
keywords = json.loads(sys.argv[1])
try:
    df = ak.fund_etf_spot_em()
    if df is None or df.empty:
        print(json.dumps({"ok": False, "error": "empty etf spot"}))
        raise SystemExit(0)
    name_col = "名称" if "名称" in df.columns else df.columns[1]
    flow_col = None
    for c in ["主力净流入-净额", "主力净流入", "今日主力净流入-净额"]:
        if c in df.columns:
            flow_col = c
            break
    ratio_col = None
    for c in ["主力净流入-净占比", "今日主力净流入-净占比"]:
        if c in df.columns:
            ratio_col = c
            break
    rows = []
    total_flow = 0.0
    count = 0
    for _, row in df.iterrows():
        name = str(row.get(name_col, ""))
        if not any(k in name for k in keywords):
            continue
        flow = float(row.get(flow_col, 0) or 0) if flow_col else 0.0
        ratio = float(row.get(ratio_col, 0) or 0) if ratio_col else 0.0
        rows.append({"name": name, "net_flow": flow, "net_ratio": ratio})
        total_flow += flow
        count += 1
    score = 0.0
    if count > 0:
        avg_ratio = sum(r["net_ratio"] for r in rows) / count
        score = max(-1.0, min(1.0, avg_ratio / 5.0))
    print(json.dumps({
        "ok": True,
        "score": round(score, 4),
        "total_net_flow": round(total_flow, 2),
        "top_etfs": sorted(rows, key=lambda x: abs(x["net_flow"]), reverse=True)[:8],
        "source": "akshare_fund_etf_spot_em"
    }, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
`;

function fetchTechEtfFlow(options = {}) {
  const now = Date.now();
  if (etfCache && now - etfCache.cached_at < ETF_CACHE_TTL_MS) {
    return etfCache.payload;
  }
  const keywords = options.keywords || TECH_ETF_KEYWORDS;
  const result = runPython(ETF_FLOW_SCRIPT, [JSON.stringify(keywords)]);
  const payload = result.ok
    ? {
        score: Number(result.score) || 0,
        total_net_flow: result.total_net_flow ?? null,
        top_etfs: result.top_etfs || [],
        source: result.source || "akshare_fund_etf_spot_em",
        cached_at: now,
        degraded: false
      }
    : {
        score: 0,
        top_etfs: [],
        source: "degraded",
        cached_at: now,
        degraded: true,
        error: result.error || "etf_flow_failed"
      };
  etfCache = { cached_at: now, payload };
  return payload;
}

function fetchLonghuBangForSymbol(symbol, options = {}) {
  const code = normalizeSymbolCode(symbol);
  if (!code) {
    return { on_lhb: false, net_buy: null, days_ago: null, source: "invalid_symbol", degraded: true };
  }

  const lookbackDays = Number(options.lookback_days ?? options.lookbackDays ?? 5);
  const cacheKey = `${code}:${lookbackDays}`;
  const cached = lhbCache.get(cacheKey);
  if (cached && Date.now() - cached.cached_at < LHB_CACHE_TTL_MS) {
    return cached.payload;
  }

  const script = `
import json, sys
from datetime import datetime, timedelta
code = sys.argv[1]
lookback = int(sys.argv[2])
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}))
    raise SystemExit(0)
try:
    hits = []
    today = datetime.now()
    for i in range(lookback):
        d = today - timedelta(days=i)
        if d.weekday() >= 5:
            continue
        ds = d.strftime("%Y%m%d")
        try:
            df = ak.stock_lhb_stock_detail_em(symbol=code, date=ds)
        except Exception:
            continue
        if df is None or df.empty:
            continue
        net_col = None
        for c in ["净买额", "龙虎榜净买额", "买入额"]:
            if c in df.columns:
                net_col = c
                break
        net_buy = float(df[net_col].iloc[0]) if net_col else 0.0
        hits.append({"date": ds, "net_buy": net_buy})
    if not hits:
        print(json.dumps({"ok": True, "on_lhb": False, "net_buy": None, "days_ago": None, "source": "akshare_stock_lhb_stock_detail_em"}))
    else:
        best = hits[0]
        days_ago = (today - datetime.strptime(best["date"], "%Y%m%d")).days
        print(json.dumps({
            "ok": True,
            "on_lhb": True,
            "net_buy": best["net_buy"],
            "days_ago": days_ago,
            "hits": hits[:3],
            "source": "akshare_stock_lhb_stock_detail_em"
        }, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
`;

  const result = runPython(script, [code, String(lookbackDays)], PYTHON_TIMEOUT_MS);
  const payload = result.ok
    ? {
        on_lhb: result.on_lhb === true,
        net_buy: result.net_buy ?? null,
        days_ago: result.days_ago ?? null,
        hits: result.hits || [],
        source: result.source || "akshare_stock_lhb_stock_detail_em",
        degraded: false
      }
    : {
        on_lhb: false,
        net_buy: null,
        days_ago: null,
        source: "degraded",
        degraded: true,
        error: result.error || "lhb_failed"
      };

  lhbCache.set(cacheKey, { cached_at: Date.now(), payload });
  return payload;
}

function getTechSentimentExtras(symbol, options = {}) {
  const techMode = resolveTechMode(options.configOverride);
  if (!techMode.enabled) {
    return {
      etf_flow_score: 0,
      lhb_boost: 0,
      sentiment_bonus: 0,
      degraded: false,
      skipped: true
    };
  }

  const item = options.item || { symbol, name: options.name || "" };
  const techInfo = classifyTechStock(item);
  if (!techInfo.is_tech) {
    return {
      etf_flow_score: 0,
      lhb_boost: 0,
      sentiment_bonus: 0,
      degraded: false,
      skipped: true,
      tech_category: null
    };
  }

  const etf = options.skip_etf ? { score: 0, degraded: true } : fetchTechEtfFlow(options);
  const lhb = options.skip_lhb
    ? { on_lhb: false, degraded: true }
    : fetchLonghuBangForSymbol(symbol, options);

  let lhbBoost = 0;
  if (lhb.on_lhb) {
    lhbBoost = 12;
    if (Number.isFinite(lhb.net_buy) && lhb.net_buy > 0) {
      lhbBoost += Math.min(8, Math.log10(Math.max(lhb.net_buy, 1)) * 2);
    }
  }

  const etfBoost = Math.round(clamp(etf.score, -1, 1) * 10);
  const sentimentBonus = Math.min(20, Math.max(0, lhbBoost + etfBoost));

  return {
    tech_category: techInfo.tech_category,
    etf_flow_score: etf.score,
    etf_top: (etf.top_etfs || []).slice(0, 3),
    lhb_on: lhb.on_lhb,
    lhb_net_buy: lhb.net_buy,
    lhb_days_ago: lhb.days_ago,
    lhb_boost: Math.round(lhbBoost),
    sentiment_bonus: sentimentBonus,
    degraded: etf.degraded || lhb.degraded,
    sources: [etf.source, lhb.source].filter(Boolean)
  };
}

function resetSentimentAdapterCache() {
  etfCache = null;
  lhbCache.clear();
}

module.exports = {
  fetchTechEtfFlow,
  fetchLonghuBangForSymbol,
  getTechSentimentExtras,
  resetSentimentAdapterCache,
  TECH_ETF_KEYWORDS
};
