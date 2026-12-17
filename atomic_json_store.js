const fs = require("fs");
const path = require("path");

function sleepSync(ms) {
  const view = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(view, 0, 0, ms);
}

function withFileLock(filePath, callback, options = {}) {
  const lockPath = `${filePath}.lock`;
  const timeoutMs = Number(options.timeoutMs || 3000);
  const staleMs = Number(options.staleMs || 30000);
  const started = Date.now();
  let fd;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (statError) {
        if (statError.code === "ENOENT") continue;
        throw statError;
      }
      if (Date.now() - started >= timeoutMs) throw new Error(`Timed out waiting for state lock: ${lockPath}`);
      sleepSync(20);
    }
  }
  try {
    return callback();
  } finally {
    fs.closeSync(fd);
    try { fs.unlinkSync(lockPath); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function writeJsonAtomicUnlocked(filePath, value, options = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, "w", options.mode || 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  return value;
}

function writeJsonAtomic(filePath, value, options = {}) {
  return withFileLock(filePath, () => writeJsonAtomicUnlocked(filePath, value, options), options);
}

function updateJsonAtomic(filePath, fallback, updater, options = {}) {
  return withFileLock(filePath, () => {
    const current = readJson(filePath, fallback);
    const next = updater(current);
    writeJsonAtomicUnlocked(filePath, next, options);
    return next;
  }, options);
}

function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

module.exports = { withFileLock, writeJsonAtomic, writeJsonAtomicUnlocked, updateJsonAtomic, readJson };
