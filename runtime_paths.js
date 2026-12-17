const fs = require("fs");
const path = require("path");

function runtimeRoot() {
  const configured = String(process.env.ASHARE_RUNTIME_DIR || "").trim();
  return configured ? path.resolve(configured) : path.join(__dirname, "runtime");
}

function runtimePath(...parts) {
  const root = runtimeRoot();
  const target = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return target;
}

module.exports = { runtimeRoot, runtimePath };
