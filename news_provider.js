/**
 * Per-symbol news fetch: Sina HTML scrape (primary), AkShare Eastmoney (fallback), mock.
 */
const fs = require("fs");
const path = require("path");
const { writeJsonAtomic } = require("./atomic_json_store");
const { runtimePath } = require("./runtime_paths");
const { spawnSync } = require("child_process");
const config = require("./config.json");
const { calendarTodayYmd } = require("./data_provider");
const { getPythonSubprocessEnv } = require("./python_subprocess_env");

const NEWS_CACHE_DIR = path.dirname(runtimePath("news_cache", ".directory"));
const LOCAL_VENV_PYTHON = path.join(__dirname, ".venv", "bin", "python");
const DEFAULT_MAX_HEADLINES = 10;

const MOCK_NEWS_BY_SYMBOL = {
  "600519.SH": [
    { title: "High-end liquor demand remains resilient after channel checks", source: "mock_research_wire", published_at: "T-1", tags: ["demand"], score: 0.35 },
    { title: "Distributor inventory pressure stays manageable", source: "mock_market_digest", published_at: "T-2", tags: ["inventory"], score: 0.15 }
  ],
  "000001.SZ": [
    { title: "Retail banking margin pressure remains a near-term headwind", source: "mock_bank_digest", published_at: "T-1", tags: ["margin"], score: -0.25 },
    { title: "Asset quality indicators broadly stable in latest sector update", source: "mock_research_wire", published_at: "T-2", tags: ["credit"], score: 0.15 }
  ],
  "002594.SZ": [
    { title: "New energy vehicle sales momentum remains firm", source: "mock_auto_digest", published_at: "T-1", tags: ["sales"], score: 0.35 },
    { title: "Battery supply chain cost volatility draws investor attention", source: "mock_supply_chain_wire", published_at: "T-2", tags: ["cost"], score: -0.2 }
  ]
};

function normalizeSymbol(symbol) {
  return String(symbol || "").toUpperCase().trim();
}

function plainCode(symbol) {
  return normalizeSymbol(symbol).split(".")[0];
}

function pythonExe() {
  if (fs.existsSync(LOCAL_VENV_PYTHON)) return LOCAL_VENV_PYTHON;
  return "python3";
}

function runPythonScript(script, timeoutMs = 30000) {
  const result = spawnSync(pythonExe(), ["-c", script], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: getPythonSubprocessEnv()
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(String(result.stderr || result.stdout || "python failed").trim());
  }
  const raw = String(result.stdout || "").trim();
  const jsonLine = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{") || l.startsWith("["))
    .pop();
  return JSON.parse(jsonLine || raw || "[]");
}

/** YYYYMMDD / YYYY-MM-DD / URL fragment -> YYYY-MM-DD */
function normalizePublishedAt(raw) {
  const s = String(raw || "").trim();
  if (/^T-\d+$/i.test(s)) return s.toUpperCase();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const compact = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  return null;
}

function cachePath(symbol) {
  const safe = normalizeSymbol(symbol).replace(/\./g, "_");
  return path.join(NEWS_CACHE_DIR, `${safe}.json`);
}

function readCacheEntry(symbol) {
  const cfg = config.sentiment || {};
  if (cfg.cache_enabled === false) return null;
  const p = cachePath(symbol);
  if (!fs.existsSync(p)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    const ttlMin = Number(cfg.cache_ttl_minutes ?? 30);
    const ageMs = Date.now() - Number(data.timestamp || 0);
    const stale = ageMs > ttlMin * 60 * 1000;
    return {
      ...data,
      cache_stale: stale,
      cache_age_minutes: Math.round(ageMs / 60000),
      cache_ttl_minutes: ttlMin
    };
  } catch (_) {
    return null;
  }
}

function readCache(symbol) {
  const entry = readCacheEntry(symbol);
  if (!entry || entry.cache_stale) return null;
  return entry;
}

function writeCache(symbol, payload) {
  const cfg = config.sentiment || {};
  if (cfg.cache_enabled === false) return;
  try {
    fs.mkdirSync(NEWS_CACHE_DIR, { recursive: true });
    writeJsonAtomic(cachePath(symbol), { timestamp: Date.now(), ...payload });
  } catch (_) {}
}

function getMockHeadlines(symbol, lookbackDays) {
  const normalized = normalizeSymbol(symbol);
  const rows = MOCK_NEWS_BY_SYMBOL[normalized] || [
    {
      title: "No symbol-specific mock headlines; neutral watchlist sentiment",
      source: "mock_market_digest",
      published_at: "T-1",
      tags: ["neutral"],
      score: 0
    }
  ];
  return rows.slice(0, Math.max(1, lookbackDays)).map((item) => ({
    ...item,
    symbol: normalized,
    published_at: item.published_at || "T-1"
  }));
}

function fetchSinaNewsRaw(symbol) {
  const stockCode = plainCode(symbol);
  const script = `
import requests, json, re
from datetime import datetime
stock_code = ${JSON.stringify(stockCode)}
sina_code = f"sh{stock_code}" if stock_code.startswith("6") else f"sz{stock_code}"
try:
    url = f"https://finance.sina.com.cn/realstock/company/{sina_code}/nc.shtml"
    headers = {"User-Agent": "Mozilla/5.0 (compatible; OpenClawResearch/1.0)"}
    response = requests.get(url, headers=headers, timeout=12)
    response.encoding = "gb2312"
    html = response.text
    pattern = r'<a[^>]*href="([^"]*finance\\.sina\\.com\\.cn/(?:stock|roll)[^"]*)"[^>]*>([^<]{10,100})</a>'
    matches = re.findall(pattern, html)
    seen = set()
    news_items = []
    skip = ("点这里配置", "level2", "名师团", "股市雷达")
    for link, title in matches:
        t = title.strip()
        if not t or len(t) <= 10 or t in seen or any(x in t for x in skip):
            continue
        seen.add(t)
        dm = re.search(r"(\\d{4}-\\d{2}-\\d{2})", link)
        dt = dm.group(1) if dm else datetime.now().strftime("%Y-%m-%d")
        news_items.append({"title": t, "datetime": dt, "src": "sina_finance", "link": link})
    print(json.dumps(news_items[:15], ensure_ascii=False))
except Exception as e:
    print(json.dumps({"error": str(e)}))
`;
  const data = runPythonScript(script);
  if (data && data.error) throw new Error(data.error);
  return Array.isArray(data) ? data : [];
}

function fetchEastmoneyNewsRaw(symbol) {
  const code = plainCode(symbol);
  const script = `
import json
try:
    import akshare as ak
except Exception as e:
    print(json.dumps({"error": f"akshare import failed: {e}"}))
    raise SystemExit(0)
symbol = ${JSON.stringify(code)}
try:
    df = ak.stock_news_em(symbol=symbol)
    if df is None or df.empty:
        print(json.dumps([]))
        raise SystemExit(0)
    rows = []
    for _, row in df.iterrows():
        title = str(row.get("新闻标题", row.get("title", ""))).strip()
        if not title:
            continue
        pub = str(row.get("发布时间", row.get("datetime", "")))[:19]
        src = str(row.get("文章来源", "eastmoney"))
        rows.append({"title": title, "datetime": pub, "src": "akshare_eastmoney_news", "source_name": src})
    print(json.dumps(rows[:15], ensure_ascii=False))
except Exception as e:
    print(json.dumps({"error": str(e)}))
`;
  const data = runPythonScript(script, 45000);
  if (data && data.error) throw new Error(data.error);
  return Array.isArray(data) ? data : [];
}

function mapRawToHeadlines(rawRows, symbol, newsSource) {
  const today = calendarTodayYmd();
  const maxH = Number(config.sentiment?.max_headlines ?? DEFAULT_MAX_HEADLINES);
  return (rawRows || []).slice(0, maxH).map((item, index) => {
    let published = normalizePublishedAt(item.datetime || item.published_at);
    let dateInferred = false;
    if (!published) {
      published = today;
      dateInferred = true;
    }
    return {
      title: String(item.title || "").trim() || "No title",
      source: item.src || newsSource,
      published_at: published,
      date_inferred: dateInferred,
      tags: ["news", newsSource],
      score: Number.isFinite(Number(item.score)) ? Number(item.score) : 0,
      symbol: normalizeSymbol(symbol),
      link: item.link || null
    };
  });
}

/**
 * @returns {Promise<{ headlines: object[], news_source: string, from_cache: boolean, cache_llm?: object }>}
 */
async function fetchHeadlines(symbol, options = {}) {
  const normalized = normalizeSymbol(symbol);
  const lookback = Number(options.lookback_days || config.sentiment?.lookback_days || 5);
  const priority = options.news_priority || config.sentiment?.news_priority || ["sina", "eastmoney", "mock"];

  if (Array.isArray(options.headlines) && options.headlines.length) {
    return { headlines: options.headlines, news_source: "provided", from_cache: false };
  }

  const cachedEntry = readCacheEntry(normalized);
  if (cachedEntry && Array.isArray(cachedEntry.headlines) && cachedEntry.headlines.length && !options.force_refresh) {
    if (cachedEntry.cache_stale && options.from_scan) {
      return {
        headlines: cachedEntry.headlines,
        news_source: cachedEntry.news_source || "cache",
        from_cache: true,
        cache_stale: true,
        cache_age_minutes: cachedEntry.cache_age_minutes,
        cache_ttl_minutes: cachedEntry.cache_ttl_minutes,
        cache_llm: cachedEntry.llm || null
      };
    }
    if (!cachedEntry.cache_stale) {
      return {
        headlines: cachedEntry.headlines,
        news_source: cachedEntry.news_source || "cache",
        from_cache: true,
        cache_stale: false,
        cache_age_minutes: cachedEntry.cache_age_minutes,
        cache_ttl_minutes: cachedEntry.cache_ttl_minutes,
        cache_llm: cachedEntry.llm || null
      };
    }
  }

  let headlines = [];
  let newsSource = "mock";

  for (const src of priority) {
    try {
      if (src === "sina") {
        const raw = fetchSinaNewsRaw(normalized);
        if (raw.length) {
          headlines = mapRawToHeadlines(raw, normalized, "sina_finance");
          newsSource = "sina";
          break;
        }
      } else if (src === "eastmoney") {
        const raw = fetchEastmoneyNewsRaw(normalized);
        if (raw.length) {
          headlines = mapRawToHeadlines(raw, normalized, "akshare_eastmoney_news");
          newsSource = "eastmoney";
          break;
        }
      } else if (src === "mock") {
        headlines = getMockHeadlines(normalized, lookback);
        newsSource = "mock";
        break;
      }
    } catch (e) {
      if (options.verbose) console.error(`news_provider ${src} failed for ${normalized}:`, e.message);
    }
  }

  if (!headlines.length) {
    headlines = getMockHeadlines(normalized, lookback);
    newsSource = "mock";
  }

  writeCache(normalized, { headlines, news_source: newsSource, llm: cachedEntry?.llm || null });
  return { headlines, news_source: newsSource, from_cache: false, cache_llm: null };
}

function updateCacheLlm(symbol, llmPayload) {
  const cached = readCache(symbol) || { headlines: [] };
  writeCache(symbol, {
    headlines: cached.headlines,
    news_source: cached.news_source || "unknown",
    llm: llmPayload
  });
}

module.exports = {
  fetchHeadlines,
  updateCacheLlm,
  readCache,
  readCacheEntry,
  getMockHeadlines,
  normalizePublishedAt,
  NEWS_CACHE_DIR
};
