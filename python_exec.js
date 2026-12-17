/**
 * Shared Python interpreter resolution for ashare_trading_agent subprocesses.
 * Prefer skill-local .venv so akshare/numpy imports match pip install location.
 */
const fs = require("fs");
const path = require("path");

const LOCAL_VENV_PYTHON = path.join(__dirname, ".venv", "bin", "python");

function pythonCommand(options = {}) {
  if (options.preferLocalVenv !== false && fs.existsSync(LOCAL_VENV_PYTHON)) {
    return LOCAL_VENV_PYTHON;
  }
  return process.env.PYTHON || process.env.ASHARE_PYTHON || "python3";
}

module.exports = { pythonCommand, LOCAL_VENV_PYTHON };
