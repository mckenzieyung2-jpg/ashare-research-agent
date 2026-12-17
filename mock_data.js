const { default_symbols: defaultSymbols } = require("./config.json");

function formatDate(date) {
  return date.toISOString().slice(0, 10);
}

function seededNoise(seed) {
  const x = Math.sin(seed) * 10000;
  return x - Math.floor(x);
}

function generateSeries(symbol, days = 80) {
  const series = [];
  const now = new Date();
  let priceBase = symbol === "600519.SH" ? 1700 : symbol === "000001.SZ" ? 11 : 230;
  for (let i = days; i > 0; i -= 1) {
    const d = new Date(now);
    d.setDate(now.getDate() - i);
    const n = seededNoise(i * (symbol.length + 7));
    const drift = (n - 0.5) * 0.04;
    const open = Number(priceBase.toFixed(2));
    const close = Number((open * (1 + drift)).toFixed(2));
    const high = Number((Math.max(open, close) * (1 + n * 0.01)).toFixed(2));
    const low = Number((Math.min(open, close) * (1 - (1 - n) * 0.01)).toFixed(2));
    const volume = Math.round(600000 + n * 1400000);
    series.push({
      date: formatDate(d),
      symbol,
      open,
      high,
      low,
      close,
      volume
    });
    priceBase = close;
  }
  return series;
}

function getMockData(symbols = defaultSymbols, days = 80) {
  return symbols.flatMap((s) => generateSeries(s, days));
}

function getSymbolData(symbol, days = 80) {
  return generateSeries(symbol, days);
}

function getLatestBar(symbol) {
  const rows = getSymbolData(symbol, 80);
  return rows[rows.length - 1];
}

module.exports = {
  getMockData,
  getSymbolData,
  getLatestBar
};
