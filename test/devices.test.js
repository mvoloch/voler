// Password-for-extension-credential exchange, its scope, revocation, and the extension ZIP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { startServer } from "../scripts/helpers/server.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TOKEN = "t".repeat(32);
let base;
let server, dir;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "voler-dev-"));
  const zip = path.join(dir, "ext.zip");
  execFileSync(process.execPath, ["scripts/build-extension.mjs", "extension", zip]);
  server = await startServer({ ...process.env, APP_TOKEN: TOKEN, DATA_FILE: path.join(dir, "links.json"), EXTENSION_ZIP: zip, ANTHROPIC_API_KEY: "", CLIENT_TOKENS: "" });
  base = server.base;
});
after(async () => { await server?.stop(dir); });

const owner = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const exchange = (password) => fetch(`${base}/api/device-token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password, name: "Teste" }) });

test("without a password set, the exchange explains what to do", async () => {
  const r = await exchange("qualquer-coisa");
  assert.equal(r.status, 409);
});

test("the password becomes a limited, revocable credential", async () => {
  assert.equal((await fetch(`${base}/api/password`, { method: "PUT", headers: owner, body: JSON.stringify({ password: "cavalo azul bateria" }) })).status, 200);
  assert.equal((await exchange("errada-errada")).status, 401);
  assert.equal((await exchange(TOKEN)).status, 401, "the long key is not exchanged for a credential");

  const r = await exchange("cavalo azul bateria");
  assert.equal(r.status, 201);
  const { token, id } = await r.json();
  assert.match(token, /^vd_/);
  assert.notEqual(token, TOKEN);

  const dev = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  assert.equal((await fetch(`${base}/api/categories`, { headers: dev })).status, 200);
  const saved = await fetch(`${base}/api/links`, { method: "POST", headers: dev, body: JSON.stringify({ url: "https://example.com/a", title: "A", source: "x" }) });
  assert.ok(saved.ok);
  const { link } = await saved.json();
  assert.equal(link.source, "chrome", "saved as the extension, not as the owner");
  assert.equal((await fetch(`${base}/api/links`, { headers: dev })).status, 200);
  assert.equal((await fetch(`${base}/api/links`, { method: "POST", headers: dev,
    body: JSON.stringify({ url: link.url, content: "x".repeat(400), captureStatus: "partial" }) })).status, 403);
  assert.equal((await fetch(`${base}/api/links/${link.id}`, { method: "PATCH", headers: dev,
    body: JSON.stringify({ acceptCapture: true }) })).status, 403);
  // Out of scope: MCP, export, settings, password, deletes.
  for (const [method, p] of [["POST", "/mcp"], ["GET", "/export.md"], ["GET", "/api/settings"], ["PUT", "/api/password"], ["GET", "/api/devices"], ["GET", "/api/curator"]]) {
    assert.equal((await fetch(base + p, { method, headers: dev, body: method === "GET" ? undefined : "{}" })).status, 403, `${method} ${p}`);
  }

  const list = await (await fetch(`${base}/api/devices`, { headers: owner })).json();
  assert.equal(list.devices.length, 1);
  assert.equal(list.devices[0].hash, undefined, "the hash is not listed");

  assert.equal((await fetch(`${base}/api/devices/${id}`, { method: "DELETE", headers: owner })).status, 200);
  assert.equal((await fetch(`${base}/api/categories`, { headers: dev })).status, 401);

  const secrets = fs.readFileSync(path.join(dir, "secrets.json"), "utf8");
  assert.ok(!secrets.includes(token), "the credential is not stored in plain text");
});

test("wrong passwords lock out like login", async () => {
  for (let i = 0; i < 5; i++) await exchange("errada-de-novo");
  assert.equal((await exchange("cavalo azul bateria")).status, 429);
});

test("the extension ZIP is public and contains the voler-extension folder", async () => {
  const r = await fetch(`${base}/extension.zip`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/zip");
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.readUInt32LE(0), 0x04034b50);
  assert.ok(buf.includes(Buffer.from("voler-extension/manifest.json")));
});

test("pages and scripts are revalidated, never served stale after an update", async () => {
  for (const f of ["/login.html", "/i18n.js", "/app.css"]) {
    const r = await fetch(base + f);
    assert.equal(r.headers.get("cache-control"), "no-cache", f);
    const etag = r.headers.get("etag");
    assert.ok(etag, `${f} has an ETag`);
    assert.equal((await fetch(base + f, { headers: { "if-none-match": etag } })).status, 304, `${f} answers 304 when unchanged`);
  }
  const app = await fetch(`${base}/app.js`, { headers: owner });
  assert.equal(app.headers.get("cache-control"), "no-cache");
});

test("HEAD gets the real headers of pages and downloads, not a login redirect", async () => {
  for (const f of ["/login.html", "/install.html", "/extension.zip"]) {
    const r = await fetch(base + f, { method: "HEAD", redirect: "manual" });
    assert.equal(r.status, 200, f);
  }
});

test("scripts and styles are addressed by content version, so no cache can serve an old one", async () => {
  const page = await (await fetch(`${base}/login.html`)).text();
  const m = page.match(/"\/styles\.css\?v=([0-9a-f]{10})"/) && page.match(/"\/i18n\.js\?v=([0-9a-f]{10})"/);
  assert.ok(m, "login.html references versioned assets");
  const index = await (await fetch(`${base}/`, { headers: owner })).text();
  const app = index.match(/"\/app\.js\?v=[0-9a-f]{10}"/);
  assert.ok(app, "index.html references a versioned app.js");
  const js = await fetch(`${base}${app[0].slice(1, -1)}`, { headers: owner });
  assert.match(js.headers.get("cache-control"), /immutable/);
  assert.match(await js.text(), /from "\/i18n\.js\?v=[0-9a-f]{10}"/, "imports inside scripts are versioned too");
  assert.equal((await fetch(`${base}/i18n.js`)).headers.get("cache-control"), "no-cache", "the plain address stays revalidated");
});

