// Settings that adapt Voler to each person: brain client, time zone and recommendation window.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../scripts/helpers/server.mjs";
import { parseHours, isAutomatic } from "../src/config.js";

const load = (env, expr) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
  `const c = await import("./src/config.js"); console.log(JSON.stringify(${expr}))`],
{ env: { SystemRoot: process.env.SystemRoot ?? "", TZ: "UTC", ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));

test("defaults suit a new installation", () => {
  assert.deepEqual(load({}, "[c.BRAIN_CLIENT, c.BRAIN_READERS, c.SOURCE_SUFFIX, c.NUDGE_HOURS, c.NUDGE_DAILY_LIMIT]"),
    ["brain", [], "+source", { from: 9, to: 20 }, 3]);
});

test("each setting can be changed, and a wrong time zone falls back", () => {
  assert.deepEqual(load({ BRAIN_CLIENT: "Notes", BRAIN_READERS: "atlas, Echo", BRAIN_SOURCE_SUFFIX: "+opened", TIMEZONE: "America/Sao_Paulo", NUDGE_HOURS: "7-12", NUDGE_DAILY_LIMIT: "0" },
    "[c.BRAIN_CLIENT, c.BRAIN_READERS, c.SOURCE_SUFFIX, c.TIMEZONE, c.NUDGE_HOURS, c.NUDGE_DAILY_LIMIT]"),
  ["notes", ["atlas", "echo"], "+opened", "America/Sao_Paulo", { from: 7, to: 12 }, 0]);
  assert.equal(load({ TIMEZONE: "Mars/Olympus" }, "c.TIMEZONE"), "UTC");
});

test("reserved names can't be the brain client", () => {
  for (const name of ["owner", "reader", "email", "chrome"]) assert.throws(() => load({ BRAIN_CLIENT: name }, "1"), name);
});

test("invalid hours fall back to 9-20", () => {
  for (const v of ["", "20-9", "9-25", "9", "a-b"]) assert.deepEqual(parseHours(v), { from: 9, to: 20 }, v);
});

test("any decision not made by the owner is automatic, whatever the client is called", () => {
  assert.equal(isAutomatic({ decidedBy: "owner" }), false);
  assert.equal(isAutomatic({ decidedBy: "an-older-client-name" }), true);
  assert.equal(isAutomatic({}), false);
  assert.equal(isAutomatic(null), false);
});

test("the server refuses to start when BRAIN_CLIENT names a missing key, and only the owner sees the settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voler-config-"));
  const env = { SystemRoot: process.env.SystemRoot ?? "", DATA_FILE: join(dir, "links.json"), APP_TOKEN: "o".repeat(32), CLIENT_TOKENS: `notes:${"n".repeat(24)}`, CURATOR_DISABLED: "1" };
  await assert.rejects(startServer({ ...env, BRAIN_CLIENT: "nots" }), /exited with 1/);
  const server = await startServer({ ...env, BRAIN_CLIENT: "notes" });
  try {
    const config = async (headers) => (await fetch(server.base + "/api/config", { headers })).json();
    assert.deepEqual(Object.keys(await config({})), ["lang", "name"]);
    assert.equal((await config({ authorization: `Bearer ${env.APP_TOKEN}` })).brain, true);
  } finally {
    await server.stop(dir);
  }
});
