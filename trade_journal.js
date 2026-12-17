const fs = require("fs");
const path = require("path");
const { withFileLock } = require("./atomic_json_store");

const JOURNAL_PATH = path.join(__dirname, "trades.jsonl");

function appendTrade(entry) {
  const line = `${JSON.stringify(entry)}\n`;
  withFileLock(JOURNAL_PATH, () => fs.appendFileSync(JOURNAL_PATH, line, "utf8"));
}

function readTrades(filters = {}) {
  if (!fs.existsSync(JOURNAL_PATH)) return [];
  const text = fs.readFileSync(JOURNAL_PATH, "utf8").trim();
  if (!text) return [];
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch (_) {
        return null;
      }
    })
    .filter(Boolean)
    .filter((row) => !filters.hypothesis_id || row.hypothesis_id === filters.hypothesis_id)
    .filter((row) => !filters.incubation_id || row.incubation_id === filters.incubation_id);
}

module.exports = {
  JOURNAL_PATH,
  appendTrade,
  readTrades
};
