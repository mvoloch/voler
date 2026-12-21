// Agents may file a Notion task only for items the owner sent them (pending request).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer } from "../scripts/helpers/server.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DB = "0123456789abcdef0123456789abcdef";
const OWNER = "o".repeat(32), ATLAS = "j".repeat(24), ECHO = "d".repeat(24);
let fake, server, dir, base;
const pages = [];
const completed = [];

before(async () => {
  fake = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/events") {
        const { event, data } = JSON.parse(body);
        if (event === "action.completed") completed.push(data.action);
        return res.end("{}");
      }
      if (req.url === `/v1/databases/${DB}`) return res.end(JSON.stringify({ title: [{ plain_text: "Tasks" }], data_sources: [{ id: "ds-1" }] }));
      if (req.url === "/v1/data_sources/ds-1") return res.end(JSON.stringify({ properties: { Name: { type: "title" }, Project: { type: "select" }, Source: { type: "url" } } }));
      if (req.url === "/v1/pages") { pages.push(JSON.parse(body)); return res.end(JSON.stringify({ id: "p", url: `https://notion.so/p${pages.length}` })); }
      res.statusCode = 404; res.end("{}");
    });
  });
  await new Promise((r) => fake.listen(0, r));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "voler-na-"));
  server = await startServer({ ...process.env, APP_TOKEN: OWNER, CLIENT_TOKENS: `atlas:${ATLAS},echo:${ECHO}`, DATA_FILE: path.join(dir, "links.json"),
      WEBHOOK_URLS: `http://127.0.0.1:${fake.address().port}/events`,
      NOTION_API_URL: `http://127.0.0.1:${fake.address().port}/v1`, ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", DEEP_DIVE_AUTO: "off" });
  base = server.base;
});
after(async () => { fake?.close(); await server?.stop(dir); });

const call = (key, method, p, body) => fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

test("Atlas can retry a completed request over HTTP and MCP without rewriting it or notifying twice", async () => {
  const url = "http://127.0.0.1/atlas-retry";
  const ingest = await call(ATLAS, "POST", "/api/ingest", { text: url, wait: true });
  assert.equal(ingest.status, 201);
  const { saved } = await ingest.json();
  assert.equal(saved.length, 1);
  const item = `/api/links/${saved[0].id}`;
  const get = async (p) => {
    const r = await call(ATLAS, "GET", p);
    assert.equal(r.status, 200);
    return r.json();
  };
  assert.ok(Array.isArray((await get("/api/suggest?limit=3&minutes=10")).links));
  assert.ok((await get("/api/links?q=&status=unread&limit=5")).links.some((l) => l.id === saved[0].id));
  const request = async () => (await (await call(OWNER, "POST", item + "/actions", { type: "agent", agent: "atlas", instruction: "file a task" })).json()).action.id;
  const listed = async (status, id) => (await get("/api/actions?status=" + status)).requests.some((a) => a.action_id === id);
  const id = await request();
  assert.ok(await listed("pending", id));
  await call(OWNER, "PUT", "/api/notion", { token: "ntn_x", database: DB });
  assert.equal((await call(ATLAS, "POST", item + "/notion", { title: "Retry test" })).status, 201);
  const close = async (action, status, result) => {
    const r = await call(ATLAS, "POST", item + "/actions/" + action, { status, result });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);
  };
  await close(id, "done", "filed");
  const first = (await get(item)).link;
  const action = first.actions.find((a) => a.id === id);
  assert.equal(action.status, "done");
  assert.equal(action.result, "filed");
  assert.ok(action.doneAt);
  await close(id, "declined", "lost response");
  assert.deepEqual((await get(item)).link.actions, first.actions);
  await close(id, "done", "duplicate");
  assert.equal((await call(ECHO, "POST", item + "/actions/" + id, {})).status, 403);
  assert.equal((await call(ATLAS, "POST", item + "/actions/000000000000", {})).status, 404);
  const retry = (await get(item)).link;
  assert.deepEqual(retry.actions, first.actions);
  assert.equal(retry.updatedAt, first.updatedAt);
  assert.ok(await listed("done", id));
  assert.ok(!await listed("declined", id));

  const declined = await request();
  await close(declined, "declined", "cannot file");
  const before = (await get(item)).link;
  const mcp = await fetch(base + "/mcp", {
    method: "POST", headers: { authorization: `Bearer ${ATLAS}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "complete_action_request",
      arguments: { link_id: saved[0].id, action_id: declined, result: "too late" } } }),
  });
  assert.equal(mcp.status, 200);
  assert.equal(JSON.parse((await mcp.json()).result.content[0].text).ok, true);
  assert.deepEqual((await get(item)).link.actions, before.actions);
  assert.ok(await listed("declined", declined));
  assert.deepEqual(completed.filter((a) => a.id === id), [action]);
  assert.equal(completed.filter((a) => a.id === declined).length, 1);
});

test("a repeated completion says nothing was recorded and keeps the current status", async () => {
  const id = (await (await call(OWNER, "POST", "/api/links", { url: "https://example.com/repeat-says" })).json()).link.id;
  const action = (await (await call(OWNER, "POST", `/api/links/${id}/actions`, { type: "agent", agent: "atlas", instruction: "x" })).json()).action.id;
  const first = await (await call(ATLAS, "POST", `/api/links/${id}/actions/${action}`, { status: "done", result: "real" })).json();
  assert.equal(first.unchanged, undefined, "the first completion is recorded");
  const again = await call(ATLAS, "POST", `/api/links/${id}/actions/${action}`, { status: "declined", result: "lost" });
  assert.equal(again.status, 200);
  const body = await again.json();
  assert.equal(body.ok, true);
  assert.equal(body.unchanged, true);
  assert.equal(body.current, "done");
});

test("only the owner and the reader can set a capture status", async () => {
  const id = (await (await call(OWNER, "POST", "/api/links", { url: "https://example.com/capture-owner" })).json()).link.id;
  assert.equal((await call(ATLAS, "POST", `/api/links/${id}/reader`, { status: "partial" })).status, 403);
  assert.equal((await call(ECHO, "POST", `/api/links/${id}/reader`, { status: "login" })).status, 403);
  const link = (await (await call(OWNER, "GET", `/api/links/${id}`)).json()).link;
  assert.equal(link.readerStatus ?? null, null, "a refused call leaves no mark");
  assert.equal((await call(OWNER, "POST", `/api/links/${id}/reader`, { status: "partial" })).status, 200);
});

test("Atlas files a Notion task only for the item sent to him", async () => {
  assert.equal((await call(OWNER, "PUT", "/api/notion", { token: "ntn_x", database: DB })).status, 200);
  const save = async (url) => (await (await call(OWNER, "POST", "/api/links", { url })).json()).link.id;
  const sent = await save("https://example.com/sent");
  const other = await save("https://example.com/other");
  assert.equal((await call(OWNER, "POST", `/api/links/${sent}/actions`, { type: "agent", agent: "atlas", instruction: "file a task" })).status, 201);

  const ok = await call(ATLAS, "POST", `/api/links/${sent}/notion`, { title: "Pull berth data", body: "- step one", project: "delay-tracker" });
  assert.equal(ok.status, 201);
  assert.equal(pages.at(-1).properties.Name.title[0].text.content, "Pull berth data");
  assert.deepEqual(pages.at(-1).properties.Source, { url: "https://example.com/sent" });
  const text = pages.at(-1).children.map((b) => b[b.type].rich_text.map((r) => r.text.content).join("")).join("\n");
  assert.match(text, /What will be done\nstep one/, "old-style body becomes 'what will be done'");
  assert.match(text, /Background/);
  assert.match(text, /Requested \(atlas, \d{4}-\d{2}-\d{2}\): file a task/, "the owner's instruction is kept");
  assert.match(text, /Filed by: atlas/);
  assert.match(text, new RegExp(`#item=${sent}`), "links back to the item");

  const full = await call(ATLAS, "POST", `/api/links/${sent}/notion`, { title: "Compare berth data", why: "Because queues drive delay.", steps: ["a", "b"], expected: "A chart.", done_when: "Chart shared." });
  assert.equal(full.status, 201);
  const text2 = pages.at(-1).children.map((b) => b[b.type].rich_text.map((r) => r.text.content).join("")).join("\n");
  assert.match(text2, /Why\nBecause queues drive delay\.\nSteps\na\nb\nWhat to expect\nA chart\.\nDone when\nChart shared\./);

  assert.equal((await call(ATLAS, "POST", `/api/links/${other}/notion`, { title: "x" })).status, 403, "not sent to Atlas");
  assert.equal((await call(ECHO, "POST", `/api/links/${sent}/notion`, { title: "x" })).status, 403, "sent to Atlas, not Echo");
  assert.equal((await call(OWNER, "POST", `/api/links/${other}/notion`, {})).status, 400, "owner without a plan or title");
  const link = (await (await call(OWNER, "GET", `/api/links/${sent}`)).json()).link;
  assert.equal(link.actions.find((a) => a.type === "notion").by, "atlas");
});

test("sending an item without a plan records the action and keeps the stage; with a plan it moves to in progress", async () => {
  const id = (await (await call(OWNER, "POST", "/api/links", { url: "https://example.com/send-to-no-plan" })).json()).link.id;
  const stage = async () => (await (await call(OWNER, "GET", `/api/links/${id}`)).json()).link.stage || "";
  assert.equal(await stage(), "");
  assert.equal((await call(OWNER, "POST", `/api/links/${id}/actions`, { type: "share" })).status, 201);
  assert.equal((await call(OWNER, "POST", `/api/links/${id}/actions`, { type: "agent", agent: "atlas", instruction: "look" })).status, 201);
  assert.equal(await stage(), "", "without a plan the item does not enter Ready to act");
  const link = (await (await call(OWNER, "GET", `/api/links/${id}`)).json()).link;
  assert.deepEqual(link.actions.map((a) => a.type), ["share", "agent"]);
  assert.equal((await call(OWNER, "PATCH", `/api/links/${id}`, { stage: "analyzed" })).status, 200);
  assert.equal((await call(OWNER, "POST", `/api/links/${id}/actions`, { type: "share" })).status, 201);
  assert.equal(await stage(), "acting");
});

test("a Notion task from Atlas for an item without a plan keeps the stage", async () => {
  assert.equal((await call(OWNER, "PUT", "/api/notion", { token: "ntn_x", database: DB })).status, 200);
  const id = (await (await call(OWNER, "POST", "/api/links", { url: "https://example.com/notion-no-plan" })).json()).link.id;
  assert.equal((await call(OWNER, "POST", `/api/links/${id}/actions`, { type: "agent", agent: "atlas", instruction: "criar tarefa" })).status, 201);
  assert.equal((await call(ATLAS, "POST", `/api/links/${id}/notion`, { title: "Tarefa sem plano" })).status, 201);
  const link = (await (await call(OWNER, "GET", `/api/links/${id}`)).json()).link;
  assert.ok(link.actions.some((a) => a.type === "notion"));
  assert.equal(link.stage || "", "");
});
