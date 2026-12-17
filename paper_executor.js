const fs = require("fs");
const path = require("path");
const config = require("./config.json");
const { getLatestBarWithSource } = require("./data_provider");
const { getSignal } = require("./signal_engine");
const { checkRisk } = require("./risk_governor");
const { appendTrade } = require("./trade_journal");
const {
  checkLiquidityForOrder,
  normalizePosition,
  applyBuyToPosition,
  applySellToPosition
} = require("./a_share_limits");
const { feeProfile, calcCosts, applyExecutionPrice } = require("./execution_costs");
const { withFileLock, writeJsonAtomic, writeJsonAtomicUnlocked } = require("./atomic_json_store");

const HUMAN_STATE_PATH = path.join(__dirname, "paper_state.json");
const AGENT_STATE_PATH = path.join(__dirname, "ai_paper_state.json");
const STATE_PATH = HUMAN_STATE_PATH;

function initState() {
  return {
    cash: config.initial_cash,
    positions: {},
    tradeDates: []
  };
}

function migratePositions(positions) {
  const out = {};
  for (const [sym, raw] of Object.entries(positions || {})) {
    out[sym] = normalizePosition(raw);
  }
  return out;
}

function readStateFile(filePath) {
  if (!fs.existsSync(filePath)) return initState();
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (typeof parsed.cash !== "number") return initState();
    return {
      cash: parsed.cash,
      positions: migratePositions(parsed.positions),
      tradeDates: parsed.tradeDates || []
    };
  } catch (_) {
    return initState();
  }
}

function writeStateFile(filePath, state) {
  writeJsonAtomic(filePath, state);
}

/** Human real mirror (sync-positions). */
function loadState() {
  return readStateFile(HUMAN_STATE_PATH);
}

/** Agent incubated shadow paper (paper_buy / paper_sell). */
function loadAgentState() {
  return readStateFile(AGENT_STATE_PATH);
}

function saveState(state) {
  writeStateFile(HUMAN_STATE_PATH, state);
}

function saveAgentState(state) {
  writeStateFile(AGENT_STATE_PATH, state);
}

function resolvePrevClose(latestResolved) {
  const bar = latestResolved.bar;
  if (Number.isFinite(bar.prev_close) && bar.prev_close > 0) return bar.prev_close;
  const bars = latestResolved.bars || [];
  if (bars.length >= 2) return bars[bars.length - 2].close;
  return null;
}

function rollPaperSession(state, today) {
  for (const sym of Object.keys(state.positions || {})) {
    const p = normalizePosition(state.positions[sym]);
    if (p.lastBuyDate && String(p.lastBuyDate).slice(0, 10) < today) {
      p.sameDayLockedShares = 0;
      p.availableToSellShares = p.shares;
      state.positions[sym] = p;
    }
  }
}

function executePaperUnlocked(action, symbol, shares) {
  const state = loadAgentState();
  const latestResolved = getLatestBarWithSource(symbol);
  const latest = latestResolved.bar;
  const signal = getSignal(symbol);
  const today = new Date().toISOString().slice(0, 10);
  rollPaperSession(state, today);
  const fp = feeProfile();
  const exec = applyExecutionPrice(action, latest.close, fp, latest);
  const price = exec.price;
  const prevClose = resolvePrevClose(latestResolved);

  const liquidity = checkLiquidityForOrder(action, latest, prevClose, symbol, latest.name);
  if (!liquidity.allowed) {
    console.warn(
      `[PAPER] liquidity_truncated: ${symbol} ${action} blocked (${liquidity.reason}) prev_close=${prevClose} close=${latest.close} volume=${latest.volume}`
    );
    return {
      ok: false,
      banner: "SIMULATION ONLY / PAPER TRADE",
      message: "Liquidity truncation: limit-up/down locked",
      owner: "AGENT",
      state_file: path.basename(AGENT_STATE_PATH),
      liquidity,
      order: { action, symbol, shares, price }
    };
  }

  let effectiveShares = shares;
  if (action === "SELL") {
    const pos = normalizePosition(state.positions[symbol]);
    const avail = pos ? pos.availableToSellShares : 0;
    if (effectiveShares > avail) {
      console.warn(
        `[PAPER] t1_lock: ${symbol} sell ${effectiveShares} capped to available_to_sell=${avail}`
      );
      effectiveShares = avail;
    }
    if (effectiveShares <= 0) {
      return {
        ok: false,
        banner: "SIMULATION ONLY / PAPER TRADE",
        message: "No shares available to sell (T+1 lock)",
        owner: "AGENT",
        state_file: path.basename(AGENT_STATE_PATH),
        order: { action, symbol, shares, price }
      };
    }
  }

  const notional = Number((effectiveShares * price).toFixed(2));
  const costs = calcCosts(action, notional, fp);
  const order = {
    action,
    symbol,
    shares: effectiveShares,
    price,
    close_price: latest.close,
    notional,
    fee_total: costs.total,
    brokerage: costs.brokerage,
    stamp_duty: costs.stamp_duty,
    slippage_rate: exec.slippage_rate_applied
  };
  const risk = checkRisk(order, state, today);

  if (!risk.pass) {
    return {
      ok: false,
      banner: "SIMULATION ONLY / PAPER TRADE",
      message: "Risk check failed",
      owner: "AGENT",
      state_file: path.basename(AGENT_STATE_PATH),
      risk,
      order
    };
  }

  if (action === "BUY") {
    const cashNeed = Number((notional + costs.total).toFixed(2));
    if (state.cash < cashNeed) {
      return {
        ok: false,
        banner: "SIMULATION ONLY / PAPER TRADE",
        message: "Insufficient simulation cash",
        owner: "AGENT",
        state_file: path.basename(AGENT_STATE_PATH),
        risk,
        order
      };
    }
    const cur = state.positions[symbol] || { shares: 0, avgPrice: 0, lastBuyDate: null };
    const newShares = cur.shares + effectiveShares;
    const totalCost = cur.avgPrice * cur.shares + notional;
    const next = applyBuyToPosition(
      { shares: newShares, avgPrice: Number((totalCost / newShares).toFixed(4)), lastBuyDate: today },
      effectiveShares,
      today
    );
    state.positions[symbol] = next;
    state.cash = Number((state.cash - cashNeed).toFixed(2));
  } else {
    const cur = normalizePosition(state.positions[symbol]);
    const next = applySellToPosition(cur, effectiveShares);
    if (!next) delete state.positions[symbol];
    else state.positions[symbol] = next;
    state.cash = Number((state.cash + notional - costs.total).toFixed(2));
  }

  state.tradeDates.push(new Date().toISOString());
  writeJsonAtomicUnlocked(AGENT_STATE_PATH, state);

  const journalEntry = {
    timestamp: new Date().toISOString(),
    symbol,
    action,
    price,
    shares: effectiveShares,
    notional,
    fee_total: costs.total,
    brokerage: costs.brokerage,
    stamp_duty: costs.stamp_duty,
    slippage_rate: exec.slippage_rate_applied,
    signal: signal.action,
    data_source: latestResolved.source,
    risk_check: { pass: risk.pass, reasons: risk.reasons },
    owner: "AGENT",
    note: "SIMULATION ONLY / PAPER TRADE"
  };
  appendTrade(journalEntry);

  return {
    ok: true,
    banner: "SIMULATION ONLY / PAPER TRADE",
    message: `${action} executed in agent paper mode`,
    owner: "AGENT",
    state_file: path.basename(AGENT_STATE_PATH),
    order,
    execution_costs: costs,
    t1_reminder:
      action === "BUY"
        ? "T+1: shares bought today cannot be sold until next trading session"
        : null,
    data_source: latestResolved.source,
    signal,
    risk,
    state
  };
}

function executePaper(action, symbol, shares) {
  return withFileLock(AGENT_STATE_PATH, () => executePaperUnlocked(action, symbol, shares), {
    timeoutMs: 10000,
    staleMs: 120000
  });
}

module.exports = {
  HUMAN_STATE_PATH,
  AGENT_STATE_PATH,
  STATE_PATH,
  executePaper,
  loadState,
  loadAgentState,
  saveState,
  saveAgentState
};
