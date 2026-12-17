const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadPitUniverse, pitUniverseContains } = require("./pit_universe");

test("PIT universe preserves historical members and trade status without current backfill", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pit-universe-"));
  const file = path.join(dir, "2020-01-03.json");
  const snapshot = loadPitUniverse("2020-01-03", {
    cachePath: file,
    fetcher: (date) => ({
      ok: true,
      rows: [
        { code: "sh.600001", trade_status: "0", name: "历史停牌样本" },
        { code: "sz.000001", trade_status: "1", name: "平安银行" }
      ]
    })
  });
  assert.equal(snapshot.point_in_time, true);
  assert.equal(snapshot.current_constituent_backfill, false);
  assert.equal(snapshot.effective_as_of, "2020-01-03");
  assert.equal(pitUniverseContains(snapshot, "600001.SH"), true);
  assert.equal(snapshot.members.find((row) => row.symbol === "600001.SH").tradable_on_snapshot_date, false);
});

test("PIT universe walks back from a non-trading date and caches the effective session", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pit-universe-"));
  const file = path.join(dir, "2020-01-05.json");
  const calls = [];
  const snapshot = loadPitUniverse("2020-01-05", {
    cachePath: file,
    fetcher: (date) => {
      calls.push(date);
      return date === "2020-01-03"
        ? { ok: true, rows: [{ code: "sh.600000", trade_status: "1", name: "浦发银行" }] }
        : { ok: false, rows: [], error: "non-trading date" };
    }
  });
  assert.deepEqual(calls, ["2020-01-05", "2020-01-04", "2020-01-03"]);
  assert.equal(snapshot.effective_as_of, "2020-01-03");
  assert.equal(loadPitUniverse("2020-01-05", { cachePath: file, fetcher: () => { throw new Error("cache missed"); } }).member_count, 1);
});
