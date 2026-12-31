import assert from "node:assert/strict";
import { test } from "node:test";
import { metres, readLength } from "../src/length.js";
import { understand } from "../src/understand.js";

test("every length from 10 cm to 99.9 m is read back as itself", () => {
  for (let pieces = 1; pieces <= 999; pieces++) {
    for (const round of ["up", "down"] as const) {
      assert.equal(readLength(metres(pieces), round), pieces);
      assert.equal(readLength(`${pieces * 10} cm`, round), pieces);
    }
  }
  for (const wrong of [undefined, "", "0", "-1", "100", "1.6.2", "two"]) assert.equal(readLength(wrong, "up"), undefined);
});

test("a message about fabric changes nothing, because messages count pieces", () => {
  const request = understand("sold 2 BK-010", [{ code: "BK-010", name: "Maroon Fabric", sizes: ["10 cm"] }]);
  assert.equal(request.kind, "ask");
});
