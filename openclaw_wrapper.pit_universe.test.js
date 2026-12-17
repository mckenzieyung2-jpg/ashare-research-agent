const test = require("node:test");
const assert = require("node:assert/strict");
const { compactPitUniverseResult } = require("./openclaw_wrapper");

test("PIT wrapper returns a bounded member preview", () => {
  const members = Array.from({ length: 7344 }, (_, index) => ({ symbol: String(index) }));
  const compact = compactPitUniverseResult({
    schema: "pit_universe.v1",
    member_count: members.length,
    members
  });
  assert.equal(compact.member_count, 7344);
  assert.equal(compact.members.length, 100);
  assert.equal(compact.members_returned, 100);
  assert.equal(compact.members_truncated, true);
});
