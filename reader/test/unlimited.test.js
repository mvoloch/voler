import { test } from "node:test";
import assert from "node:assert/strict";
import { canVisit, countVisit } from "../extract.js";

test("a zero daily cap allows the 26th visit to the same site", () => {
  const state = {};
  const now = Date.parse("2026-11-08T12:00:00Z");
  for (let i = 1; i <= 25; i++) countVisit(state, `https://example.org/${i}`, now);
  assert.equal(canVisit(state, "https://example.org/26", 25, now), false);
  assert.equal(canVisit(state, "https://example.org/26", 0, now), true);
});
