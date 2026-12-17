const test = require("node:test");
const assert = require("node:assert/strict");
const { buildPitSecurityMeta } = require("./pit_security_meta");

test("resolves historical ST name by its effective interval", () => {
  const meta = buildPitSecurityMeta(
    [
      { ts_code: "600001.SH", name: "*ST旧名", start_date: "20200101", end_date: "20231231" },
      { ts_code: "600001.SH", name: "新名", start_date: "20240101", end_date: null }
    ],
    []
  );
  assert.equal(meta.resolve("600001.SH", "2023-12-29").historical_name.is_st, true);
  assert.equal(meta.resolve("600001.SH", "2024-01-31").historical_name.name, "新名");
});

test("resolves industry membership using in/out dates without current backfill", () => {
  const meta = buildPitSecurityMeta(
    [],
    [
      { ts_code: "600001.SH", l1_code: "801010.SI", l1_name: "旧行业", in_date: "20200101", out_date: "20240630" },
      { ts_code: "600001.SH", l1_code: "801020.SI", l1_name: "新行业", in_date: "20240701", out_date: null }
    ]
  );
  assert.equal(meta.resolve("600001.SH", "2024-06-28").historical_industry.l1_name, "旧行业");
  assert.equal(meta.resolve("600001.SH", "2024-07-31").historical_industry.l1_name, "新行业");
  assert.equal(meta.resolve("600002.SH", "2024-07-31").historical_industry.l1_name, null);
});
