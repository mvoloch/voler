// A failed write must not block the next ones: before the fix, one error stopped the server from saving until a restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.js";

test("the store saves again after a failed write, and nothing is lost", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voler-save-"));
  try {
    const file = path.join(dir, "links.json");
    const store = await new Store(file).load();
    fs.rmSync(file, { force: true });
    fs.mkdirSync(path.join(file, "in-the-way"), { recursive: true }); // renaming over a non-empty folder fails
    await assert.rejects(store.add({ url: "https://example.com/first" }));
    fs.rmSync(file, { recursive: true });
    await store.add({ url: "https://example.com/second" });
    const saved = JSON.parse(fs.readFileSync(file, "utf8")).links.map((l) => l.url);
    assert.deepEqual(saved, ["https://example.com/second", "https://example.com/first"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
