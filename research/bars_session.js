/**
 * Shared bars payload for alpha research, validation, and backtest within one run.
 */
const { resolveSymbolBarsForRange } = require("../data_provider");

function sessionKey(symbol, startDate, endDate, useCase) {
  return `${String(symbol).toUpperCase()}|${startDate}|${endDate}|${useCase}`;
}

async function loadBarsSession({ symbol, startDate, endDate, useCase = "backtest" }) {
  const { source, bars, quality, price_semantics: priceSemantics } = await resolveSymbolBarsForRange(symbol, startDate, endDate, { useCase });
  return Object.freeze({
    symbol: String(symbol).toUpperCase(),
    startDate,
    endDate,
    useCase,
    source,
    bars: bars || [],
    quality,
    price_semantics: priceSemantics,
    key: sessionKey(symbol, startDate, endDate, useCase),
    loaded_at: new Date().toISOString()
  });
}

function sliceBarsForBacktest(session, startDate, endDate) {
  if (!session?.bars?.length) {
    return { source: session?.source || "unknown", bars: [], quality: session?.quality || null, warning: "empty_bars_session" };
  }
  const start = String(startDate).slice(0, 10);
  const end = String(endDate).slice(0, 10);
  const bars = session.bars.filter((b) => {
    const d = String(b.date || "").slice(0, 10);
    return d >= start && d <= end;
  });
  const warnings = [];
  if (String(session.startDate).slice(0, 10) > start || String(session.endDate).slice(0, 10) < end) {
    warnings.push("backtest_range_exceeds_session_window");
  }
  if (!bars.length) warnings.push("no_bars_in_backtest_slice");
  return {
    source: session.source,
    bars,
    quality: session.quality,
    price_semantics: session.price_semantics,
    bars_source: "bars_session",
    session_key: session.key,
    warnings
  };
}

function toDataPayload(session) {
  return {
    source: session.source,
    bars: session.bars,
    quality: session.quality,
    session_key: session.key
  };
}

module.exports = {
  sessionKey,
  loadBarsSession,
  sliceBarsForBacktest,
  toDataPayload
};
