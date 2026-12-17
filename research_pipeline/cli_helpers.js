/**
 * Shared CLI command formatting for review next_steps and usage text.
 */
function formatRunCommand(hypothesisId, symbols = ["600519.SH"], startDate, endDate) {
  const symArg = Array.isArray(symbols)
    ? symbols.length === 1
      ? symbols[0]
      : symbols.join(",")
    : String(symbols || "600519.SH");
  const parts = ["node index.js research-pipeline run", hypothesisId, symArg];
  if (startDate) parts.push(startDate);
  if (endDate) parts.push(endDate);
  return parts.join(" ");
}

module.exports = {
  formatRunCommand
};
