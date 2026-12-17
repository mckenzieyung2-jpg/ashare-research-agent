/**
 * Optional research_pipeline context stamped onto agent paper trades.
 * Inactive / expired incubation context must not tag new paper fills.
 */
const DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

let activeContext = null;

function isContextActive(context) {
  if (!context) return false;
  const status = String(context.status || "running");
  if (status !== "running") return false;
  if (context.expires_at && Number.isFinite(Date.parse(context.expires_at))) {
    if (Date.now() > Date.parse(context.expires_at)) return false;
  }
  return true;
}

function setPaperTradeContext(context) {
  if (!context) {
    activeContext = null;
    return null;
  }
  const startedAt = context.started_at || new Date().toISOString();
  const startedMs = Date.parse(startedAt);
  const expiresAt =
    context.expires_at ||
    new Date((Number.isFinite(startedMs) ? startedMs : Date.now()) + DEFAULT_TTL_MS).toISOString();
  activeContext = {
    hypothesis_id: context.hypothesis_id || null,
    incubation_id: context.incubation_id || null,
    symbols: Array.isArray(context.symbols)
      ? context.symbols.map((s) => String(s).toUpperCase())
      : [],
    started_at: startedAt,
    status: context.status || "running",
    expires_at: expiresAt
  };
  return activeContext;
}

function getPaperTradeContext(symbol, options = {}) {
  if (!activeContext) return null;
  const includeInactive = options.includeInactive === true;
  const active = isContextActive(activeContext);
  if (!active && !includeInactive) {
    if (activeContext.expires_at && Date.now() > Date.parse(activeContext.expires_at)) {
      activeContext = null;
    }
    return null;
  }
  if (!symbol) return activeContext;
  const sym = String(symbol).toUpperCase();
  if (activeContext.symbols.length && !activeContext.symbols.includes(sym)) return null;
  return activeContext;
}

function clearPaperTradeContext() {
  activeContext = null;
}

function syncPaperTradeContextFromIncubation(incubation) {
  if (!incubation) return null;
  const status = String(incubation.status || "running");
  if (status === "failed" || status === "retired" || status === "stopped") {
    if (!activeContext || activeContext.incubation_id === incubation.incubation_id) {
      clearPaperTradeContext();
    }
    return null;
  }
  if (activeContext && activeContext.incubation_id && activeContext.incubation_id !== incubation.incubation_id) {
    return activeContext;
  }
  return setPaperTradeContext({
    ...(activeContext || {}),
    hypothesis_id: incubation.hypothesis_id || activeContext?.hypothesis_id,
    incubation_id: incubation.incubation_id,
    symbols: incubation.symbols || activeContext?.symbols || [],
    started_at: incubation.started_at || activeContext?.started_at,
    status
  });
}

module.exports = {
  DEFAULT_TTL_MS,
  setPaperTradeContext,
  getPaperTradeContext,
  clearPaperTradeContext,
  syncPaperTradeContextFromIncubation,
  isContextActive
};
