/**
 * Local daily-bar cache keyed by symbol, price semantics, source, and bar date.
 * Historical ranges stay valid. A request that needs the latest completed
 * A-share session misses once that session is absent.
 */
const fs = require("fs");
const path = require("path");
const { withFileLock, writeJsonAtomicUnlocked, readJson } = require("./atomic_json_store");
const { runtimeRoot } = require("./runtime_paths");

const SCHEMA = "daily_bar_cache.v1";
const SESSION_CLOSE_MINUTES = 15 * 60 + 5;

function addDays(iso, delta) {
  const date = new Date(`${String(iso).slice(0, 10)}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

function isWeekend(iso) {
  const dow = new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
}

function calendarDayDiff(earlier, later) {
  const start = Date.parse(`${String(earlier).slice(0, 10)}T00:00:00Z`);
  const end = Date.parse(`${String(later).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.round((end - start) / 86400000);
}

function shanghaiClock(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(now);
  const value = (type) => parts.find((part) => part.type === type).value;
  return {
    date: `${value("year")}-${value("month")}-${value("day")}`,
    minutes: Number(value("hour")) * 60 + Number(value("minute"))
  };
}

function lastCompletedSessionDate(now = new Date()) {
  const clock = shanghaiClock(now);
  if (isWeekend(clock.date)) {
    let cursor = clock.date;
    while (isWeekend(cursor)) cursor = addDays(cursor, -1);
    return cursor;
  }
  if (clock.minutes < SESSION_CLOSE_MINUTES) {
    let cursor = addDays(clock.date, -1);
    while (isWeekend(cursor)) cursor = addDays(cursor, -1);
    return cursor;
  }
  return clock.date;
}

function safeSegment(value) {
  const text = String(value || "").trim();
  if (!text || text === "." || text === "..") return "_";
  return text.replace(/[^A-Za-z0-9._-]/g, "_");
}

function cacheFile(options = {}, mkdir = false) {
  const root = options.cacheRoot ? path.resolve(options.cacheRoot) : runtimeRoot();
  const file = path.join(
    root,
    "daily_bar_cache",
    safeSegment(options.symbol),
    safeSegment(options.priceSemantics || "raw"),
    `${safeSegment(options.source)}.json`
  );
  if (mkdir) fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

function normalizeBars(bars) {
  return (Array.isArray(bars) ? bars : [])
    .filter((bar) => bar && String(bar.date || "").slice(0, 10))
    .map((bar) => ({ ...bar, date: String(bar.date).slice(0, 10) }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

function readRecord(filePath) {
  try {
    const value = readJson(filePath, null);
    if (!value || value.schema !== SCHEMA || !Array.isArray(value.bars)) return null;
    return value;
  } catch {
    return null;
  }
}

function read(options = {}) {
  const record = readRecord(cacheFile(options));
  if (!record) return null;
  if (record.symbol !== options.symbol) return null;
  if (record.source !== options.source) return null;
  if (record.price_semantics !== (options.priceSemantics || "raw")) return null;
  return record;
}

function writeMerged(options = {}) {
  const incoming = normalizeBars(options.bars);
  if (!incoming.length) throw new Error("daily_bar_cache_empty");
  const file = cacheFile(options, true);
  const maxBars = Math.max(1, Math.floor(Number(options.maxBars) || 1500));
  return withFileLock(file, () => {
    const current = readRecord(file);
    const byDate = new Map();
    for (const bar of current?.bars || []) {
      if (bar && bar.date) byDate.set(String(bar.date).slice(0, 10), bar);
    }
    for (const bar of incoming) byDate.set(bar.date, bar);
    const merged = normalizeBars([...byDate.values()]);
    const trimmed = merged.slice(-maxBars);
    const record = {
      schema: SCHEMA,
      symbol: options.symbol,
      source: options.source,
      price_semantics: options.priceSemantics || "raw",
      latest_bar_date: trimmed[trimmed.length - 1].date,
      bar_count: trimmed.length,
      bars: trimmed
    };
    writeJsonAtomicUnlocked(file, record);
    return record;
  });
}

function coverageDecision(bars, options = {}) {
  const sorted = normalizeBars(bars);
  const latest = sorted.length ? sorted[sorted.length - 1].date : null;
  const now = options.now instanceof Date ? options.now : new Date();
  const lastSession = lastCompletedSessionDate(now);
  const base = { latest_bar_date: latest, last_completed_session: lastSession };
  if (!sorted.length) return { hit: false, reason: "empty", ...base };

  if (options.cacheMode === "range") {
    const startIso = String(options.startIso || "").slice(0, 10);
    const endIso = String(options.endIso || "").slice(0, 10);
    const sliced = sorted.filter((bar) => (!startIso || bar.date >= startIso) && (!endIso || bar.date <= endIso));
    if (!sliced.length) return { hit: false, reason: "empty_range", ...base };
    const earliest = sliced[0].date;
    const rangeLatest = sliced[sliced.length - 1].date;
    const ranged = { ...base, latest_bar_date: rangeLatest, bars: sliced };
    if (startIso && calendarDayDiff(startIso, earliest) > 5) {
      return { hit: false, reason: "missing_start", ...ranged };
    }
    if (endIso && endIso >= lastSession) {
      if (rangeLatest < lastSession) return { hit: false, reason: "stale", ...ranged };
    } else if (endIso && calendarDayDiff(rangeLatest, endIso) > 5) {
      return { hit: false, reason: "missing_end", ...ranged };
    }
    return { hit: true, reason: "range_cover", ...ranged };
  }

  const days = Number(options.days);
  const expected = Number(options.expectedMinRows);
  const needed = Math.max(
    Number.isFinite(days) && days > 0 ? days : 0,
    Number.isFinite(expected) && expected > 0 ? expected : 0
  );
  if (needed && sorted.length < needed) return { hit: false, reason: "short", ...base };
  if (latest < lastSession) return { hit: false, reason: "stale", ...base };
  return { hit: true, reason: "tail_cover", ...base };
}

module.exports = {
  SCHEMA,
  addDays,
  lastCompletedSessionDate,
  cacheFile,
  normalizeBars,
  read,
  writeMerged,
  coverageDecision
};
