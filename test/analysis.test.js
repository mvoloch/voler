// Project relevance, screenshot reading and text completion, with a simulated Claude.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { Store, topProject, suggest } from "../src/store.js";
import { createPipeline } from "../src/pipeline.js";
import { analyzeForProjects } from "../src/analyze.js";
import { fallbackParams, structured } from "../src/llm.js";

const tmp = () => new Store(path.join(os.tmpdir(), `an-${process.pid}-${Math.random()}.json`)).load();

function fake(handler) {
  const calls = [];
  return {
    calls,
    beta: { messages: { create: async (req) => { calls.push(req); return { stop_reason: "end_turn", model: req.model, content: [{ type: "text", text: JSON.stringify(handler(req)) }] }; } } },
  };
}

const ANALYSIS = {
  verdict: "read", priority: "high", reason: "Uses berth queue time to predict ETA.",
  projects: [{ name: "delay-tracker", score: 91, why: "same problem" }, { name: "running-plan", score: 2, why: "nothing" }, { name: "made-up", score: 99, why: "x" }],
  action: "Test berth queue time.",
};

test("first run has only one example project, disabled", async () => {
  const s = await tmp();
  assert.equal(s.projects.length, 1);
  assert.equal(s.projects[0].active, false);
});

test("analysis sorts projects, drops made-up names and records its basis", async () => {
  const client = fake(() => ANALYSIS);
  const a = await analyzeForProjects({ url: "https://a.com", title: "ETA", content: "x ".repeat(300) }, [
    { name: "delay-tracker", description: "delays", active: true },
    { name: "running-plan", description: "running", active: true },
    { name: "disabled", description: "z", active: false },
  ], { client });
  assert.deepEqual(a.projects.map((p) => p.name), ["delay-tracker", "running-plan"]);
  assert.equal(a.basis, "text");
  const req = client.calls[0];
  assert.deepEqual(req.output_config.format.schema.properties.projects.items.properties.name.enum, ["delay-tracker", "running-plan"]);
  assert.match(req.messages[0].content, /delay-tracker: delays/);
  assert.equal(req.model, "claude-sonnet-5-6");
  assert.equal(req.fallbacks, "default");
});

test("fallback is only sent to models that accept it", () => {
  assert.deepEqual(fallbackParams("claude-haiku-5-5"), {});
  assert.equal(fallbackParams("claude-sonnet-5-5").fallbacks, "default");
  assert.equal(fallbackParams("claude-sonnet-5-6").fallbacks, "default");
  assert.equal(fallbackParams("claude-opus-5-6").fallbacks, "default");
});

test("a response that misses the schema is retried once, then reported", async () => {
  const stops = (list) => {
    const calls = [];
    return { calls, beta: { messages: { create: async (req) => {
      calls.push(req);
      const stop_reason = list[calls.length - 1];
      return { stop_reason, model: req.model, content: stop_reason === "end_turn" ? [{ type: "text", text: '{"ok":true}' }] : [] };
    } } } };
  };
  const ask = (client) => structured({ model: "claude-sonnet-5-6", system: "s", content: "c", schema: {}, client });
  const recovers = stops(["schema_enforcement_failed", "end_turn"]);
  assert.deepEqual((await ask(recovers)).data, { ok: true });
  assert.equal(recovers.calls.length, 2);
  const fails = stops(["schema_enforcement_failed", "schema_enforcement_failed"]);
  await assert.rejects(ask(fails), /did not match the requested format/);
  assert.equal(fails.calls.length, 2);
});

test("login-walled page is flagged and completed when text arrives", async () => {
  const s = await tmp();
  s.projects = [{ name: "delay-tracker", description: "delays", active: true }];
  const client = fake(() => ANALYSIS);
  const p = createPipeline(s, { client });
  // ".invalid" URLs never resolve: simulates a page we cannot read.
  const { link, ready } = await p.saveLink({ url: "https://post.invalid/feed/123", source: "share" });
  await ready;
  assert.equal(s.get(link.id).needsContent, true);
  assert.equal(s.get(link.id).analysis.basis, "title");
  assert.equal(s.query({ needsContent: "1" }).length, 1);

  const again = await p.saveLink({ url: "https://post.invalid/feed/123?utm_source=share", content: "post text ".repeat(60), source: "chrome" });
  assert.equal(again.duplicate, true);
  assert.equal(again.completed, true);
  await again.ready;
  const done = s.get(link.id);
  assert.equal(done.needsContent, false);
  assert.equal(done.analysis.basis, "text");
  assert.equal(topProject(done), "delay-tracker");
  assert.equal(s.query({ project: "delay-tracker" }).length, 1);
  assert.ok(suggest(s.links, {})[0].reason.includes("high for delay-tracker"));
});

test("a screenshot becomes an item with the text and link read from the image", async () => {
  const s = await tmp();
  s.projects = [{ name: "delay-tracker", description: "delays", active: true }];
  const client = fake((req) => {
    if (req.messages[0].content[0]?.type === "image") {
      return { url: "https://www.linkedin.com/posts/abc", platform: "LinkedIn", author: "Jane", title: "ETA forecasting with AIS", text: "Post content ".repeat(40) };
    }
    return ANALYSIS;
  });
  const p = createPipeline(s, { client });
  const { link, ready } = await p.saveImage({ buffer: Buffer.from("png"), mediaType: "image/png", text: "", source: "share" });
  assert.match(link.url, /^print:/);
  await ready;
  const done = s.get(link.id);
  assert.equal(done.url, "https://www.linkedin.com/posts/abc");
  assert.equal(done.title, "ETA forecasting with AIS");
  assert.match(done.content, /^Author: Jane/);
  assert.equal(done.needsContent, false);
  assert.equal(done.analysis.verdict, "read");
});
