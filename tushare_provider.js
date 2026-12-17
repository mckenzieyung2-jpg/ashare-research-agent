const { execFileSync } = require("child_process");
const fs = require("fs");
const https = require("https");
const path = require("path");

const DEFAULT_ENDPOINT = "https://api.tushare.pro";
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_TOKEN_FILE = path.join(__dirname, ".tushare_token");

function resolveTushareToken(options = {}) {
  const envToken = String(options.token || process.env.TUSHARE_TOKEN || "").trim();
  if (envToken) return envToken;
  const tokenFile = options.tokenFile || process.env.TUSHARE_TOKEN_FILE || DEFAULT_TOKEN_FILE;
  try {
    return String(fs.readFileSync(tokenFile, "utf8")).trim();
  } catch (_) {
    return "";
  }
}

function parseResponseBody(body) {
  if (!body || typeof body !== "object") return { ok: false, error: "Tushare returned an invalid response" };
  if (Number(body.code) !== 0) {
    return {
      ok: false,
      error: body.msg || `Tushare API error code ${body.code}`,
      code: body.code
    };
  }
  const fields = Array.isArray(body.data?.fields) ? body.data.fields : [];
  const items = Array.isArray(body.data?.items) ? body.data.items : [];
  return {
    ok: true,
    fields,
    rows: items.map((item) => Object.fromEntries(fields.map((field, index) => [field, item[index]])))
  };
}

function requestSync(apiName, params = {}, fields = "", options = {}) {
  const token = resolveTushareToken(options);
  if (!token) return { ok: false, error: "TUSHARE_TOKEN is not configured" };
  try {
    const endpoint = options.endpoint || process.env.TUSHARE_API_URL || DEFAULT_ENDPOINT;
    const payload = JSON.stringify({ api_name: apiName, token, params, fields });
    const output = execFileSync(
      "curl",
      [
        "--silent",
        "--show-error",
        "--fail",
        "--max-time",
        String(Math.ceil((options.timeoutMs || DEFAULT_TIMEOUT_MS) / 1000)),
        "--header",
        "Content-Type: application/json",
        "--header",
        "User-Agent: ashare-research-agent/0.54",
        "--data-binary",
        "@-",
        endpoint
      ],
      {
        input: payload,
        encoding: "utf8",
        timeout: options.timeoutMs || DEFAULT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024
      }
    );
    return parseResponseBody(JSON.parse(String(output).trim() || "{}"));
  } catch (error) {
    return { ok: false, error: `Tushare request failed: ${error.message}` };
  }
}

function requestAsync(apiName, params = {}, fields = "", options = {}) {
  const token = resolveTushareToken(options);
  if (!token) return Promise.resolve({ ok: false, error: "TUSHARE_TOKEN is not configured" });
  const endpoint = new URL(options.endpoint || process.env.TUSHARE_API_URL || DEFAULT_ENDPOINT);
  const payload = JSON.stringify({
    api_name: apiName,
    token,
    params,
    fields
  });
  return new Promise((resolve) => {
    const request = https.request(
      endpoint,
      {
        method: "POST",
        timeout: options.timeoutMs || DEFAULT_TIMEOUT_MS,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          "User-Agent": "ashare-research-agent/0.54"
        }
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => {
          try {
            resolve(parseResponseBody(JSON.parse(body)));
          } catch (error) {
            resolve({ ok: false, error: `Tushare response parse failed: ${error.message}` });
          }
        });
      }
    );
    request.on("timeout", () => request.destroy(new Error("request timed out")));
    request.on("error", (error) => resolve({ ok: false, error: `Tushare request failed: ${error.message}` }));
    request.end(payload);
  });
}

function compactToIso(value) {
  const ymd = String(value || "");
  if (!/^\d{8}$/.test(ymd)) return ymd.slice(0, 10);
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
}

function normalizeDailyRows(dailyRows, adjustmentRows = [], priceSemantics = "raw") {
  const factorByDate = new Map(
    adjustmentRows.map((row) => [String(row.trade_date), Number(row.adj_factor)])
  );
  const latestFactorEntry = [...factorByDate.entries()]
    .filter(([, value]) => Number.isFinite(value) && value > 0)
    .sort(([dateA], [dateB]) => dateB.localeCompare(dateA))[0];
  const latestFactor = latestFactorEntry ? latestFactorEntry[1] : null;
  if (priceSemantics === "adjusted" && !latestFactor) {
    return { ok: false, error: "Tushare adj_factor returned no usable factors" };
  }
  const rows = dailyRows.map((row) => {
    const factor = factorByDate.get(String(row.trade_date));
    const multiplier =
      priceSemantics === "adjusted" && Number.isFinite(factor) && factor > 0 ? factor / latestFactor : 1;
    return {
      date: compactToIso(row.trade_date),
      open: Number(row.open) * multiplier,
      high: Number(row.high) * multiplier,
      low: Number(row.low) * multiplier,
      close: Number(row.close) * multiplier,
      // Tushare daily.vol is in lots (手); the framework standard is shares.
      volume: Number(row.vol) * 100,
      // Tushare daily.amount is in thousand CNY; the framework standard is CNY.
      amount: Number(row.amount) * 1000,
      volume_source: "tushare_volume_shares",
      volume_confidence: "reported",
      amount_source: "tushare_amount_cny"
    };
  });
  return { ok: true, rows };
}

function fetchDailyRange(symbol, startDate, endDate, options = {}) {
  const params = { ts_code: symbol, start_date: startDate, end_date: endDate };
  const dailyResult = requestSync(
    "daily",
    params,
    "ts_code,trade_date,open,high,low,close,vol,amount",
    options
  );
  if (!dailyResult.ok) return dailyResult;
  if ((options.priceSemantics || "raw") === "adjusted") {
    const adj = requestSync("adj_factor", params, "ts_code,trade_date,adj_factor", options);
    if (!adj.ok) return adj;
    const normalized = normalizeDailyRows(dailyResult.rows, adj.rows, "adjusted");
    return normalized.ok
      ? { ok: true, rows: normalized.rows, price_semantics: "adjusted", source: "tushare" }
      : normalized;
  }
  const normalized = normalizeDailyRows(dailyResult.rows, [], "raw");
  return normalized.ok
    ? { ok: true, rows: normalized.rows, price_semantics: "raw", source: "tushare" }
    : normalized;
}

async function fetchDailyRangeAsync(symbol, startDate, endDate, options = {}) {
  const priceSemantics = options.priceSemantics || "raw";
  const params = { ts_code: symbol, start_date: startDate, end_date: endDate };
  const daily = await requestAsync(
    "daily",
    params,
    "ts_code,trade_date,open,high,low,close,vol,amount",
    options
  );
  if (!daily.ok) return daily;
  let adjustments = [];
  if (priceSemantics === "adjusted") {
    const adj = await requestAsync("adj_factor", params, "ts_code,trade_date,adj_factor", options);
    if (!adj.ok) return adj;
    adjustments = adj.rows;
  }
  const normalized = normalizeDailyRows(daily.rows, adjustments, priceSemantics);
  return normalized.ok
    ? { ok: true, rows: normalized.rows, price_semantics: priceSemantics, source: "tushare" }
    : normalized;
}

module.exports = {
  DEFAULT_ENDPOINT,
  resolveTushareToken,
  parseResponseBody,
  normalizeDailyRows,
  requestSync,
  requestAsync,
  fetchDailyRange,
  fetchDailyRangeAsync
};
