const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { writeJsonAtomic, readJson, withFileLock } = require("./atomic_json_store");

test("atomic JSON store writes complete JSON and releases lock", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-json-"));
  const file = path.join(dir, "state.json");
  writeJsonAtomic(file, { version: 1, rows: [1, 2] });
  assert.deepEqual(readJson(file), { version: 1, rows: [1, 2] });
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test("active lock rejects a second writer instead of corrupting state", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-json-"));
  const file = path.join(dir, "state.json");
  withFileLock(file, () => {
    assert.throws(() => writeJsonAtomic(file, { bad: true }, { timeoutMs: 30, staleMs: 10000 }), /Timed out/);
  });
});
