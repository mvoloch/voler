// Notion tasks against a fake Notion API: connect, property mapping, page shape (data source parent).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const DB = "0123456789abcdef0123456789abcdef";
const seen = [];
let fake, notion;
before(async () => {
  fake = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, version: req.headers["notion-version"], body: body ? JSON.parse(body) : null });
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== "Bearer ntn_good") { res.statusCode = 401; return res.end("{}"); }
      if (req.url === `/v1/databases/${DB}`) return res.end(JSON.stringify({ title: [{ plain_text: "Tasks" }], url: "https://notion.so/tasks", data_sources: [{ id: "ds-1", name: "Tasks" }] }));
      if (req.url === "/v1/data_sources/ds-1") return res.end(JSON.stringify({ properties: { Task: { type: "title" }, Projeto: { type: "select" }, Source: { type: "url" }, Status: { type: "status" } } }));
      if (req.url === "/v1/pages") return res.end(JSON.stringify({ id: "page-1", url: "https://notion.so/page-1" }));
      res.statusCode = 404; res.end("{}");
    });
  });
  await new Promise((r) => fake.listen(0, r));
  process.env.NOTION_API_URL = `http://127.0.0.1:${fake.address().port}/v1`;
  notion = await import("../src/notion.js");
});
after(() => fake.close());

test("connects with a database link and maps title, project and source properties", async () => {
  const conn = await notion.connectNotion("ntn_good", `https://www.notion.so/workspace/Tasks-${DB}?v=1`);
  assert.equal(conn.dataSourceId, "ds-1");
  assert.deepEqual(conn.map, { title: "Task", source: "Source", project: "Projeto", projectType: "select" });
  assert.equal(seen[0].version, "2025-09-03");
  await assert.rejects(notion.connectNotion("ntn_bad", DB), /rejected the token/);
  await assert.rejects(notion.connectNotion("ntn_good", "not a link"), /link to a Notion database/);
});

test("creates the task under the data source, with project, source and body blocks", async () => {
  const conn = await notion.connectNotion("ntn_good", DB);
  const page = await notion.createNotionTask("ntn_good", conn, { title: "Test berth queue", body: "Context\n- pull data\n1. compare", sourceUrl: "https://a.com/x", project: "delay-tracker", volerUrl: "https://voler.example.com" });
  assert.equal(page.url, "https://notion.so/page-1");
  const sent = seen.at(-1).body;
  assert.deepEqual(sent.parent, { type: "data_source_id", data_source_id: "ds-1" });
  assert.equal(sent.properties.Task.title[0].text.content, "Test berth queue");
  assert.deepEqual(sent.properties.Projeto, { select: { name: "delay-tracker" } });
  assert.deepEqual(sent.properties.Source, { url: "https://a.com/x" });
  assert.deepEqual(sent.children.map((b) => b.type), ["paragraph", "bulleted_list_item", "numbered_list_item", "paragraph", "paragraph"]);
  const voler = sent.children.at(-1).paragraph.rich_text;
  assert.deepEqual(voler.at(-1), { type: "text", text: { content: "https://voler.example.com", link: { url: "https://voler.example.com" } } });
});

test("inline code and bold keep their formatting in Notion", async () => {
  assert.deepEqual(notion.richText("Run `pytest -q` on **both** branches"), [
    { type: "text", text: { content: "Run " } },
    { type: "text", text: { content: "pytest -q" }, annotations: { code: true } },
    { type: "text", text: { content: " on " } },
    { type: "text", text: { content: "both" }, annotations: { bold: true } },
    { type: "text", text: { content: " branches" } },
  ]);
});
