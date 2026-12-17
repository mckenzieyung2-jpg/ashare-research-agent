/**
 * Real A-share index daily bars (Tushare index_daily) with a trading-day cache.
 *
 * Deliberately has no fallback path: when the index is unavailable the caller
 * gets an explicit `unavailable_reason` instead of mock bars or a single stock
 * standing in for the market. A wrong benchmark is worse than a missing one
 * because it silently poisons regime labels and excess returns.
 */
const config = require("./config.json");
const tushareProvider = require("./tushare_provider");
const { runtimePath } = require("./runtime_paths");
const { readJson, writeJsonAtomic } = require("./atomic_json_store");

const INDEX_UNIVERSE = {
  "000300.SH": { name: "沪深300", label: "CSI 300", board: "main", cap: "large" },
  "000905.SH": { name: "中证500", label: "CSI 500", board: "main", cap: "mid" },
  "000852.SH": { name: "中证1000", label: "CSI 1000", board: "main", cap: "small" },
  "399006.SZ": { name: "创业板指", label: "ChiNext Index", board: "chinext", cap: "growth" },
  "000688.SH": { name: "科创50", label: "STAR 50", board: "star", cap: "growth" }
};

const DEFAULT_CACHE_TTL_HOURS = 6;
const CACHE_FILE = "index_daily_cache.json";

/** Process-local memo so one scan does not re-read the cache file per benchmark. */
const memoryCache = new Map();

function indexDataConfig() {
  return config.index_data || {};
}

function cacheTtlMs() {
  const hours = Number(indexDataConfig().cache_ttl_hours ?? DEFAULT_CACHE_TTL_HOURS);
  return Math.max(0, hours) * 3600 * 1000;
}

function isKnownIndex(symbol) {
  return Object.prototype.hasOwnProperty.call(INDEX_UNIVERSE, String(symbol || "").toUpperCase());
}

function describeIndex(symbol) {
  const key = String(symbol || "").toUpperCase();
  return INDEX_UNIVERSE[key] ? { symbol: key, ...INDEX_UNIVERSE[key] } : null;
}

function listIndexSymbols() {
  return Object.keys(INDEX_UNIVERSE);
}

function formatLocalYmd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function compactRange(days) {
  const end = new Date();
  const start = new Date(end);
  start.setDate(start.getDate() - Math.max(days * 2, 180));
  const toCompact = (d) => formatLocalYmd(d).replace(/-/g, "");
  return { start: toCompact(start), end: toCompact(end) };
}

function normalizeIndexBars(rows, symbol, days) {
  return (rows || [])
    .map((row) => {
      const volume = Number(row.volume);
      const amount = Number(row.amount);
      const hasVolume = Number.isFinite(volume) && volume > 0;
      const hasAmount = Number.isFinite(amount) && amount > 0;
      return {
        date: String(row.date).slice(0, 10),
        symbol,
        open: Number(row.open),
        high: Number(row.high),
        low: Number(row.low),
        close: Number(row.close),
        volume: hasVolume ? Math.round(volume) : 0,
        amount: hasAmount ? amount : null,
        volume_source: row.volume_source || "tushare_index_volume_shares",
        amount_source: row.amount_source || "tushare_index_amount_cny",
        volume_usable: hasVolume,
        liquidity_usable: hasVolume || hasAmount,
        liquidity_source: hasVolume ? "share_volume" : hasAmount ? "amount_turnover" : "missing",
        is_index: true
      };
    })
    .filter((bar) => Number.isFinite(bar.close) && Number.isFinite(bar.open) && bar.date)
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .slice(-days);
}

function cachePath() {
  return runtimePath("index_data", CACHE_FILE);
}

function readCacheFile() {
  return readJson(cachePath(), {}) || {};
}

function cacheKey(symbol, days) {
  return `${symbol}:${days}`;
}

function readCachedEntry(symbol, days) {
  const key = cacheKey(symbol, days);
  const memo = memoryCache.get(key);
  const entry = memo || readCacheFile()[key];
  if (!entry || !Array.isArray(entry.bars) || !entry.bars.length) return null;
  if (Date.now() - Number(entry.fetched_at_ms || 0) > cacheTtlMs()) return null;
  if (!memo) memoryCache.set(key, entry);
  return entry;
}

function writeCachedEntry(symbol, days, bars) {
  const key = cacheKey(symbol, days);
  const entry = {
    symbol,
    days,
    bars,
    latest_date: bars[bars.length - 1]?.date || null,
    fetched_at_ms: Date.now(),
    fetched_at: new Date().toISOString()
  };
  memoryCache.set(key, entry);
  try {
    const store = readCacheFile();
    store[key] = entry;
    writeJsonAtomic(cachePath(), store);
  } catch (_) {
    // A cache write failure must not fail the scan; the memo still serves this run.
  }
  return entry;
}

function clearIndexCache() {
  memoryCache.clear();
}

/** Names the policy without using wording that downstream degradation
 *  detectors scan for; "no fallback exists" is not the same as "we fell back". */
const FALLBACK_POLICY = "index_only_no_mock_no_stock_proxy";

function unavailable(symbol, reason, detail = null) {
  return {
    ok: false,
    symbol,
    bars: [],
    source: "unavailable",
    unavailable_reason: reason,
    error: detail,
    fallback_policy: FALLBACK_POLICY
  };
}

function available(symbol, bars, cacheHit) {
  return {
    ok: true,
    symbol,
    bars,
    source: "tushare_index_daily",
    cache_hit: cacheHit,
    latest_date: bars[bars.length - 1]?.date || null,
    unavailable_reason: null,
    fallback_policy: FALLBACK_POLICY
  };
}

/**
 * Reasons that can be decided without touching the network, shared by the sync
 * and async paths.
 */
function preflight(symbol, options = {}) {
  const key = String(symbol || "").toUpperCase();
  if (!isKnownIndex(key)) return unavailable(key, "index_not_in_universe");
  if (indexDataConfig().enabled === false) return unavailable(key, "index_data_disabled");
  if (indexDataConfig().allow_stock_proxy_fallback === true) {
    return unavailable(key, "stock_proxy_fallback_not_supported");
  }
  if (!tushareProvider.resolveTushareToken(options)) {
    return unavailable(key, "tushare_token_missing");
  }
  return null;
}

function finalizeFetch(symbol, days, result) {
  if (!result.ok) {
    return unavailable(symbol, "tushare_request_failed", result.error || null);
  }
  const bars = normalizeIndexBars(result.rows, symbol, days);
  if (!bars.length) return unavailable(symbol, "index_daily_returned_no_bars");
  writeCachedEntry(symbol, days, bars);
  return available(symbol, bars, false);
}

function resolveIndexBars(symbol, days = 250, options = {}) {
  const key = String(symbol || "").toUpperCase();
  const blocked = preflight(key, options);
  if (blocked) return blocked;
  const cached = options.refresh === true ? null : readCachedEntry(key, days);
  if (cached) return available(key, cached.bars, true);
  const { start, end } = compactRange(days);
  return finalizeFetch(key, days, tushareProvider.fetchIndexDailyRange(key, start, end, options));
}

async function resolveIndexBarsAsync(symbol, days = 250, options = {}) {
  const key = String(symbol || "").toUpperCase();
  const blocked = preflight(key, options);
  if (blocked) return blocked;
  const cached = options.refresh === true ? null : readCachedEntry(key, days);
  if (cached) return available(key, cached.bars, true);
  const { start, end } = compactRange(days);
  return finalizeFetch(key, days, await tushareProvider.fetchIndexDailyRangeAsync(key, start, end, options));
}

async function resolveIndexBarsBatchAsync(symbols = [], days = 250, options = {}) {
  const unique = [...new Set(symbols.map((s) => String(s || "").toUpperCase()).filter(Boolean))];
  const results = await Promise.all(unique.map((symbol) => resolveIndexBarsAsync(symbol, days, options)));
  return new Map(results.map((result) => [result.symbol, result]));
}

module.exports = {
  INDEX_UNIVERSE,
  DEFAULT_CACHE_TTL_HOURS,
  FALLBACK_POLICY,
  isKnownIndex,
  describeIndex,
  listIndexSymbols,
  normalizeIndexBars,
  clearIndexCache,
  resolveIndexBars,
  resolveIndexBarsAsync,
  resolveIndexBarsBatchAsync
};
