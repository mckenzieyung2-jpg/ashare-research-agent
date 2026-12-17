/**
 * RESEARCH ONLY — Tencent public forward-adjusted daily bars for offline studies.
 * Prices are qfq; volume is raw shares (lots x 100), so volume ratios can jump on
 * bonus-share dates. Results are cached as JSON under the caller's output dir.
 */
const fs = require("fs");
const path = require("path");
const https = require("https");

const SOURCE = "tencent_http_qfq";
const ROW_CAP = 640;

function tencentCode(symbol) {
  const [code, ex] = symbol.split(".");
  return `${ex.toLowerCase()}${code}`;
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { timeout: 20000 }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(new Error(`bad json from ${url}: ${body.slice(0, 120)}`));
          }
        });
      })
      .on("error", reject)
      .on("timeout", function onTimeout() {
        this.destroy(new Error(`timeout ${url}`));
      });
  });
}

function twoYearWindows(start, end) {
  const out = [];
  let s = start;
  while (s <= end) {
    const candidate = `${Number(s.slice(0, 4)) + 2}-${s.slice(5)}`;
    const e = candidate > end ? end : candidate;
    out.push([s, e]);
    const next = new Date(`${e}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    s = next.toISOString().slice(0, 10);
  }
  return out;
}

async function fetchTencentQfqDaily(symbol, { start, end, cacheDir }) {
  const cacheFile = cacheDir ? path.join(cacheDir, `${symbol}.json`) : null;
  if (cacheFile && fs.existsSync(cacheFile)) {
    const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    const startGrace = new Date(`${start}T00:00:00Z`);
    startGrace.setUTCDate(startGrace.getUTCDate() + 7);
    const coversStart = cached.fetch_start
      ? cached.fetch_start <= start
      : cached.bars?.[0]?.date <= startGrace.toISOString().slice(0, 10);
    if (cached.fetch_end === end && coversStart) return cached.bars;
  }
  const code = tencentCode(symbol);
  const byDate = new Map();
  for (const [s, e] of twoYearWindows(start, end)) {
    let json = null;
    for (let attempt = 0; attempt < 3 && !json; attempt += 1) {
      try {
        json = await getJson(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${code},day,${s},${e},${ROW_CAP},qfq`);
      } catch (err) {
        if (attempt === 2) throw err;
      }
    }
    const node = json?.data?.[code] || {};
    const rows = node.qfqday || node.day || [];
    if (rows.length >= ROW_CAP) throw new Error(`${symbol} window ${s}..${e} hit the ${ROW_CAP}-row cap`);
    for (const r of rows) {
      const [date, open, close, high, low, vol] = r;
      const bar = {
        date,
        open: Number(open),
        high: Number(high),
        low: Number(low),
        close: Number(close),
        volume: Number(vol) * 100,
        volume_usable: true
      };
      if ([bar.open, bar.high, bar.low, bar.close].every((v) => Number.isFinite(v) && v > 0)) byDate.set(date, bar);
    }
  }
  const bars = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (cacheFile) {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ symbol, source: SOURCE, fetch_start: start, fetch_end: end, bars }));
  }
  return bars;
}

async function fetchMany(symbols, options, concurrency = 6, onProgress = null) {
  const out = {};
  const failures = {};
  let next = 0;
  async function worker() {
    while (next < symbols.length) {
      const sym = symbols[next];
      next += 1;
      try {
        out[sym] = await fetchTencentQfqDaily(sym, options);
      } catch (err) {
        failures[sym] = err.message || String(err);
      }
      if (onProgress) onProgress(Object.keys(out).length + Object.keys(failures).length, symbols.length);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { bars: out, failures };
}

module.exports = { SOURCE, fetchTencentQfqDaily, fetchMany, tencentCode };
