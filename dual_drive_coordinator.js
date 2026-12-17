/**
 * Human vs Agent dual-track ownership coordinator (Phase 2 pre-simulation).
 * paper_state.json  = HUMAN real mirror (sync-positions)
 * ai_paper_state.json = AGENT incubated shadow paper
 */
const config = require("./config.json");
const { loadState, loadAgentState, AGENT_STATE_PATH } = require("./paper_executor");
const { normalizePosition } = require("./a_share_limits");
const { listHumanTrades } = require("./human_ledger");
const { readTrades } = require("./trade_journal");
const { getSymbolMetaCached } = require("./scanner_modes");
const { inferSectorFromName, normalizeSector } = require("./scanner_pool_funnel");
const { getLatestBarWithSource } = require("./data_provider");

const OWNER_HUMAN = "HUMAN";
const OWNER_AGENT = "AGENT";

function tagPosition(pos, owner) {
  return { ...normalizePosition(pos), owner };
}

function positionsWithOwner(positions, owner) {
  const out = {};
  for (const [sym, pos] of Object.entries(positions || {})) {
    out[sym] = tagPosition(pos, owner);
  }
  return out;
}

function buildMergedPositionList(humanRealPositions, agentIncubatedPositions) {
  const list = [];
  for (const [symbol, pos] of Object.entries(humanRealPositions || {})) {
    const owner = pos.owner || OWNER_HUMAN;
    list.push({
      symbol,
      ...pos,
      owner,
      track_id: `${owner}:${symbol}`
    });
  }
  for (const [symbol, pos] of Object.entries(agentIncubatedPositions || {})) {
    const owner = pos.owner || OWNER_AGENT;
    list.push({
      symbol,
      ...pos,
      owner,
      track_id: `${owner}:${symbol}`
    });
  }
  return list;
}

function getMergedPositionSymbols(dualTrack) {
  const list = dualTrack?.merged_position_list;
  if (Array.isArray(list) && list.length) {
    return [...new Set(list.map((row) => row.symbol).filter(Boolean))];
  }
  const nested = dualTrack?.merged_positions;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const humanKeys = Object.keys(nested.human || {});
    const agentKeys = Object.keys(nested.agent || {});
    return [...new Set([...humanKeys, ...agentKeys])];
  }
  return Object.keys(nested || {});
}

function buildDualTrackSnapshot() {
  const humanState = loadState();
  const agentState = loadAgentState();
  const human_real_positions = positionsWithOwner(humanState.positions, OWNER_HUMAN);
  const agent_incubated_positions = positionsWithOwner(agentState.positions, OWNER_AGENT);
  const merged_positions = {
    human: human_real_positions,
    agent: agent_incubated_positions
  };
  const merged_position_list = buildMergedPositionList(
    human_real_positions,
    agent_incubated_positions
  );

  return {
    human_state: humanState,
    agent_state: agentState,
    human_cash: humanState.cash,
    agent_incubated_cash: agentState.cash,
    human_real_positions,
    agent_incubated_positions,
    merged_positions,
    merged_position_list
  };
}

function loadAgentIncubatedState() {
  return loadAgentState();
}

function getRecentHumanTrades(limit = 3) {
  const { trades } = listHumanTrades({ limit });
  return trades.slice().reverse().map((t) => ({
    ...t,
    owner: OWNER_HUMAN,
    source: "human_ledger"
  }));
}

function getRecentAgentTrades(limit = 3) {
  return readTrades()
    .slice(-limit)
    .reverse()
    .map((t) => ({
      ...t,
      owner: OWNER_AGENT,
      source: "agent_paper"
    }));
}

function resolveSymbolSector(symbol) {
  const meta = getSymbolMetaCached(symbol, { allowStale: true });
  if (meta?.industry) return normalizeSector(meta.industry);
  try {
    const latest = getLatestBarWithSource(symbol);
    const name = latest?.bar?.name || latest?.bar?.symbol_name || "";
    const inferred = inferSectorFromName(name);
    if (inferred) return normalizeSector(inferred);
  } catch (_) {
    /* ignore lookup failure */
  }
  return "unknown";
}

function buildMergedSectorDistribution(dualTrack) {
  const counts = {};
  const list = dualTrack?.merged_position_list;
  if (Array.isArray(list) && list.length) {
    for (const row of list) {
      if (!row?.symbol) continue;
      const sector = resolveSymbolSector(row.symbol);
      counts[sector] = (counts[sector] || 0) + 1;
    }
    return counts;
  }
  for (const sym of getMergedPositionSymbols(dualTrack)) {
    const sector = resolveSymbolSector(sym);
    counts[sector] = (counts[sector] || 0) + 1;
  }
  return counts;
}

function getSectorsAtCap(sectorDistribution, maxPerSector) {
  const cap = Math.max(1, Number(maxPerSector) || 3);
  return Object.entries(sectorDistribution || {})
    .filter(([, count]) => count >= cap)
    .map(([sector, count]) => ({ sector, count, cap }));
}

function buildSectorRiskReminders(dualTrack) {
  const maxPerSector = config.scanner?.max_symbols_per_sector ?? 3;
  const sectorDistribution = buildMergedSectorDistribution(dualTrack);
  return getSectorsAtCap(sectorDistribution, maxPerSector).map(
    ({ sector, count }) =>
      `【风控顾问】：当前账户在 [${sector}] 暴露已达配置上限（${count}/${maxPerSector}），系统已对该板块执行漏斗熔断顺延，请队长暂停实盘开仓该行业。`
  );
}

module.exports = {
  AI_PAPER_STATE_PATH: AGENT_STATE_PATH,
  OWNER_HUMAN,
  OWNER_AGENT,
  loadAgentIncubatedState,
  buildDualTrackSnapshot,
  buildMergedPositionList,
  getMergedPositionSymbols,
  getRecentHumanTrades,
  getRecentAgentTrades,
  resolveSymbolSector,
  buildMergedSectorDistribution,
  getSectorsAtCap,
  buildSectorRiskReminders
};
