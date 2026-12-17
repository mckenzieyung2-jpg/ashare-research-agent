const config = require("./config.json");
const { getMockData, getSymbolData, getLatestBar } = require("./mock_data");
const { getRealMarketData, getRealSymbolData, getRealLatestBar } = require("./real_data");

function getProviderMode() {
  return (config.data_mode || "mock").toLowerCase();
}

function getMarketData(symbols, days = 80) {
  const mode = getProviderMode();
  if (mode === "real") return getRealMarketData(symbols, days);
  return getMockData(symbols, days);
}

function getSymbolBars(symbol, days = 80) {
  const mode = getProviderMode();
  if (mode === "real") return getRealSymbolData(symbol, days);
  return getSymbolData(symbol, days);
}

function getLatestMarketBar(symbol) {
  const mode = getProviderMode();
  if (mode === "real") return getRealLatestBar(symbol);
  return getLatestBar(symbol);
}

module.exports = {
  getProviderMode,
  getMarketData,
  getSymbolBars,
  getLatestMarketBar
};
