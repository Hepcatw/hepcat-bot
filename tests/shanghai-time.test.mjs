import test from "node:test";
import assert from "node:assert/strict";
import { getShanghaiDayKey, getShanghaiHour } from "../shared/shanghai-time.mjs";

test("Shanghai hour is independent of host TZ and ICU literal suffixes", () => {
  const saved = process.env.TZ;
  try {
    for (const zone of ["UTC", "America/Los_Angeles", "Asia/Shanghai"]) {
      process.env.TZ = zone;
      const day = Date.UTC(2026, 0, 1);
      for (let hour = 0; hour < 24; hour++) {
        const instant = day + hour * 3_600_000;
        assert.equal(getShanghaiHour(instant), (hour + 8) % 24, zone);
        assert.equal(getShanghaiHour(instant + 3_599_999), (hour + 8) % 24);
        assert.equal(getShanghaiDayKey(instant), hour < 16 ? "2026-01-01" : "2026-01-02");
      }
      assert.equal(getShanghaiHour(Date.UTC(1990, 6, 1)), 9);
      assert.equal(getShanghaiHour(-1), 7);
    }
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});
