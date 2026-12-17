/**
 * Structured human subjective trade ledger (Phase 1).
 * Append-only causal log; does not mutate paper_state.json.
 */
const fs = require("fs");
const path = require("path");
const config = require("./config.json");
const { updateJsonAtomic, writeJsonAtomic } = require("./atomic_json_store");

const HUMAN_LEDGER_PATH = path.join(__dirname, "human_ledger.json");
const SYMBOL_RE = /^[0-9]{6}\.(SH|SZ)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ACTION_SET = new Set(["BUY", "SELL"]);
const LEDGER_VERSION = 2;
const MAX_NOTE_LEN = 500;
const MAX_REASON_LEN = 240;

function todayYmd() {
  return new Date().toISOString().slice(0, 10);
}

function emptyLedger() {
  return {
    meta: { last_updated: todayYmd(), version: LEDGER_VERSION },
    trades: []
  };
}

function normalizeSymbol(symbol) {
  return String(symbol || "").toUpperCase().trim();
}

function toNumber(v, fallback = NaN) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function timestampFromDate(dateStr) {
  const d = new Date(`${dateStr}T12:00:00.000Z`);
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : Date.now();
}

function compactReason(value) {
  return String(value || "").trim().slice(0, MAX_REASON_LEN);
}

function sanitizeScannerSnapshot(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const regime = raw.market_regime;
  const confidence = raw.research_confidence;
  const snapshot = {
    candidate_stage: raw.candidate_stage ? String(raw.candidate_stage).trim() : null,
    chase_risk_level: raw.chase_risk_level ? String(raw.chase_risk_level).trim() : null,
    chase_risk_score: Number.isFinite(Number(raw.chase_risk_score)) ? Number(raw.chase_risk_score) : null,
    why_not_buy_now: Array.isArray(raw.why_not_buy_now) ? raw.why_not_buy_now.slice(0, 8).map(compactReason).filter(Boolean) : [],
    next_tool: raw.next_tool ? String(raw.next_tool).trim() : null,
    market_regime: typeof regime === "string" ? regime : regime?.regime || null,
    regime_weight: Number.isFinite(Number(raw.regime_weight)) ? Number(raw.regime_weight) : null,
    style_regime_match: typeof raw.style_regime_match === "boolean" ? raw.style_regime_match : null,
    factor_hard_reject: raw.factor_hard_reject === true,
    research_confidence: confidence && typeof confidence === "object" ? {
      gate: confidence.gate || null,
      score: Number.isFinite(Number(confidence.score)) ? Number(confidence.score) : null,
      reasons: Array.isArray(confidence.reasons) ? confidence.reasons.slice(0, 8).map(compactReason).filter(Boolean) : []
    } : null,
    captured_at: raw.captured_at ? String(raw.captured_at) : new Date().toISOString()
  };
  return snapshot;
}

function buildEntryAudit(action, snapshot) {
  const flags = [];
  if (action === "BUY" && snapshot) {
    const chaseLevel = String(snapshot.chase_risk_level || "").toLowerCase();
    const regime = String(snapshot.market_regime || "").toLowerCase();
    if (["high", "extreme", "limit_up_blocked"].includes(chaseLevel) || Number(snapshot.chase_risk_score || 0) >= 55) {
      flags.push("chase_entry");
    }
    if (snapshot.candidate_stage && snapshot.candidate_stage !== "confirmation") {
      flags.push("entry_without_confirmation");
    }
    if (["high_vol_down", "trending_down", "bear", "bearish"].includes(regime) || snapshot.style_regime_match === false || (snapshot.regime_weight != null && snapshot.regime_weight < 0.9)) {
      flags.push("entry_against_regime");
    }
    if (snapshot.factor_hard_reject || snapshot.research_confidence?.gate === "hard_reject") {
      flags.push("entry_after_hard_reject");
    }
  }
  return {
    warning_only: true,
    flags,
    warnings: flags.map((flag) => `Human entry audit warning: ${flag}`)
  };
}

function validateHumanTrade(raw, options = {}) {
  const lotSize = Number(config.min_lot_size || 100);
  const enforceLot = options.enforce_lot !== false;
  const symbol = normalizeSymbol(raw.symbol);
  if (!SYMBOL_RE.test(symbol)) {
    throw new Error(`Invalid symbol format: ${raw.symbol}`);
  }
  const action = String(raw.action || "").toUpperCase().trim();
  if (!ACTION_SET.has(action)) {
    throw new Error(`Invalid action: ${raw.action} (expected BUY or SELL)`);
  }
  const shares = Math.floor(toNumber(raw.shares));
  if (!(shares > 0)) {
    throw new Error(`Invalid shares for ${symbol}`);
  }
  if (enforceLot && shares % lotSize !== 0) {
    throw new Error(`Shares for ${symbol} must be a multiple of ${lotSize}`);
  }
  const price = toNumber(raw.price);
  if (!(price > 0)) {
    throw new Error(`Invalid price for ${symbol}`);
  }
  const date = raw.date ? String(raw.date).slice(0, 10) : todayYmd();
  if (!DATE_RE.test(date)) {
    throw new Error(`Invalid date for ${symbol} (expected YYYY-MM-DD)`);
  }
  let timestamp = raw.timestamp != null ? Math.floor(toNumber(raw.timestamp)) : timestampFromDate(date);
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    timestamp = Date.now();
  }
  let note = raw.note != null ? String(raw.note).trim() : "";
  if (note.length > MAX_NOTE_LEN) {
    console.warn(`[human_ledger] note truncated to ${MAX_NOTE_LEN} chars for ${symbol}`);
    note = note.slice(0, MAX_NOTE_LEN);
  }
  const scannerSnapshot = sanitizeScannerSnapshot(raw.scanner_snapshot);
  return {
    timestamp,
    date,
    symbol,
    action,
    shares,
    price: Number(price.toFixed(4)),
    note,
    scanner_snapshot: scannerSnapshot,
    entry_audit: buildEntryAudit(action, scannerSnapshot)
  };
}

function parseLedgerFile(text) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object") return emptyLedger();
  const trades = Array.isArray(parsed.trades) ? parsed.trades : [];
  const meta = parsed.meta && typeof parsed.meta === "object" ? parsed.meta : {};
  return {
    meta: {
      last_updated: meta.last_updated ? String(meta.last_updated).slice(0, 10) : todayYmd(),
      version: Number(meta.version) || LEDGER_VERSION
    },
    trades
  };
}

function loadHumanLedger() {
  if (!fs.existsSync(HUMAN_LEDGER_PATH)) {
    return emptyLedger();
  }
  try {
    const text = fs.readFileSync(HUMAN_LEDGER_PATH, "utf8");
    if (!text.trim()) return emptyLedger();
    return parseLedgerFile(text);
  } catch (e) {
    console.warn(`[human_ledger] failed to read ledger; returning empty structure: ${e.message}`);
    return emptyLedger();
  }
}

function saveHumanLedger(ledger) {
  const payload = {
    meta: {
      last_updated: ledger.meta?.last_updated || todayYmd(),
      version: LEDGER_VERSION
    },
    trades: Array.isArray(ledger.trades) ? ledger.trades : []
  };
  try {
    writeJsonAtomic(HUMAN_LEDGER_PATH, payload);
  } catch (e) {
    console.warn(`[human_ledger] atomic write failed: ${e.message}`);
    throw new Error(`Failed to save human ledger: ${e.message}`);
  }
  return payload;
}

function appendHumanTrade(trade, options = {}) {
  const row = validateHumanTrade(trade, options);
  const saved = updateJsonAtomic(HUMAN_LEDGER_PATH, emptyLedger(), (current) => {
    const ledger = current && typeof current === "object" ? current : emptyLedger();
    ledger.trades = Array.isArray(ledger.trades) ? ledger.trades : [];
    ledger.trades.push(row);
    ledger.meta = { ...ledger.meta, last_updated: row.date, version: LEDGER_VERSION };
    return ledger;
  });
  return { trade: row, ledger: saved };
}

function listHumanTrades(filters = {}) {
  const ledger = loadHumanLedger();
  let rows = ledger.trades.slice();
  const symbol = filters.symbol ? normalizeSymbol(filters.symbol) : null;
  if (symbol) {
    rows = rows.filter((t) => normalizeSymbol(t.symbol) === symbol);
  }
  const dateFrom = filters.date_from ? String(filters.date_from).slice(0, 10) : null;
  const dateTo = filters.date_to ? String(filters.date_to).slice(0, 10) : null;
  if (dateFrom) rows = rows.filter((t) => String(t.date).slice(0, 10) >= dateFrom);
  if (dateTo) rows = rows.filter((t) => String(t.date).slice(0, 10) <= dateTo);
  const limit = filters.limit != null ? Math.floor(toNumber(filters.limit)) : null;
  if (Number.isFinite(limit) && limit > 0) {
    rows = rows.slice(-limit);
  }
  return {
    meta: ledger.meta,
    trades: rows,
    total_in_ledger: ledger.trades.length
  };
}

module.exports = {
  HUMAN_LEDGER_PATH,
  emptyLedger,
  validateHumanTrade,
  sanitizeScannerSnapshot,
  buildEntryAudit,
  loadHumanLedger,
  saveHumanLedger,
  appendHumanTrade,
  listHumanTrades
};
